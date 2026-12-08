use super::security::{check_origin, check_read_origin, client_ip};
use super::*;
use crate::engine::{
    BROWSER_SESSION_SECONDS, EngineError, browser_session_id, valid_name, verify_password,
};
use axum::{
    extract::{ConnectInfo, Query, State},
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;

#[derive(Clone)]
pub(crate) struct Identity {
    pub(crate) headers: HeaderMap,
    pub(crate) user: String,
    pub(crate) account: String,
    pub(crate) config: Arc<crate::config::Config>,
}
impl Identity {
    pub(crate) fn capture(
        engine: &Engine,
        config: Arc<Config>,
        headers: HeaderMap,
    ) -> Option<Self> {
        let user = identity(engine, &config, &headers)?;
        let account = engine.active_account_id(&user)?.to_owned();
        Some(Self {
            headers,
            user,
            account,
            config,
        })
    }
    pub(crate) fn verify(&self, engine: &Engine) -> Result<(), EngineError> {
        if identity(engine, &self.config, &self.headers).as_deref() != Some(&self.user)
            || engine.active_account_id(&self.user) != Some(self.account.as_str())
        {
            return Err("Please log in.".into());
        }
        Ok(())
    }
}

// Valid PHC encoding with the default Argon2 work parameters. Its verification
// result is discarded: missing and disabled accounts must never authenticate.
const DUMMY_PASSWORD_HASH: &str =
    "$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

fn verify_login_password(password: &str, expected: Option<&str>) -> bool {
    let valid = verify_password(password, expected.unwrap_or(DUMMY_PASSWORD_HASH));
    expected.is_some() && valid
}

fn cookie_name(config: &Config) -> &'static str {
    if config.production && config.base_url == "/" {
        "__Host-chat_session"
    } else {
        "chat_session"
    }
}
pub(crate) fn token<'a>(config: &Config, headers: &'a HeaderMap) -> Option<&'a str> {
    let expected = cookie_name(config);
    let mut token = None;
    for header in headers.get_all(header::COOKIE) {
        for part in header.as_bytes().split(|byte| *byte == b';') {
            let part = part.trim_ascii();
            let Some(index) = part.iter().position(|byte| *byte == b'=') else {
                continue;
            };
            if &part[..index] == expected.as_bytes() {
                let value = &part[index + 1..];
                if token.is_some() || value.is_empty() || !value.iter().all(u8::is_ascii_graphic) {
                    return None;
                }
                token = Some(std::str::from_utf8(value).ok()?);
            }
        }
    }
    token
}
#[cfg(test)]
pub(crate) fn authenticate(app: &App, headers: &HeaderMap) -> Result<String, ApiError> {
    if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Server is shutting down.",
        ));
    }
    let engine = app.engine_read_api()?;
    identity(&engine, &app.config, headers)
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Invalid or expired credential."))
}
pub(crate) async fn authenticated_identity(
    app: &App,
    headers: &HeaderMap,
) -> Result<Identity, ApiError> {
    if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Server is shutting down.",
        ));
    }
    let cached =
        super::admission::resolved(app, headers).and_then(|resolved| match resolved.principal {
            super::principal::Principal::Browser(identity) => Some((identity, resolved.store)),
            _ => None,
        });
    let headers = headers.clone();
    let config = app.config.clone();
    super::principal::authenticate(
        app,
        cached,
        move |engine| {
            Identity::capture(engine, config.clone(), headers.clone())
                .ok_or_else(|| session_error(engine, &config, &headers))
        },
        |identity, engine| {
            identity
                .verify(engine)
                .map_err(|_| session_error(engine, &identity.config, &identity.headers))
        },
    )
    .await
    .map(|(identity, ())| identity)
}

/// Any Authorization header selects the machine contract on bot-capable routes,
/// even when the credential itself is malformed.
pub(crate) fn machine(headers: &HeaderMap) -> bool {
    headers.contains_key(header::AUTHORIZATION)
}

pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let value = values.next()?.to_str().ok()?;
    if values.next().is_some() {
        return None;
    }
    value.strip_prefix("Bearer ").filter(|s| !s.is_empty())
}
pub(crate) fn identity(engine: &Engine, config: &Config, headers: &HeaderMap) -> Option<String> {
    if headers.contains_key(header::AUTHORIZATION) {
        // Machine credentials are accepted only on registered bot-capable
        // routes; the security middleware rejects them everywhere else.
        let context = crate::bots::auth::Context::from_headers(engine, headers).ok()?;
        context.user(engine).ok()
    } else {
        engine.session(token(config, headers)?)
    }
}
#[derive(Deserialize)]
pub(crate) struct Login {
    username: String,
    password: String,
}
pub(crate) async fn login(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Login>,
) -> Result<Response, ApiError> {
    check_origin(&app, &headers)?;
    if !valid_name(&input.username) || input.password.len() > crate::limits::MAX_PASSWORD_BYTES {
        return Err(error(
            StatusCode::UNAUTHORIZED,
            "Invalid username or password.",
        ));
    }
    let ip = client_ip(&app.config, peer.ip(), &headers)
        .map_err(|message| error(StatusCode::BAD_REQUEST, message))?;
    // Admit password work before reserving attempts. Busy workers must not spend
    // the caller's allowance, and login never occupies the general HTTP pool.
    let permit = app.password_permit()?;
    let reservation = app
        .attempts
        .lock()
        .map_err(|_| login_state_unavailable())?
        .admit(ip, &input.username, std::time::Instant::now())
        .map_err(|message| error(StatusCode::TOO_MANY_REQUESTS, message))?;
    super::admission::spawn_io(permit, async move {
        let result = login_inner(&app, &headers, &input, ip).await;
        // Pending attempts count until completion, so concurrent requests cannot
        // overshoot a limit. Cancelled HTTP futures still finish this bookkeeping.
        let outcome = match &result {
            Ok(_) => Some(true),
            Err(ApiError {
                status: StatusCode::UNAUTHORIZED,
                ..
            }) => Some(false),
            // Infrastructure/conflict errors release this reservation without
            // clearing failures accumulated by other login attempts.
            Err(_) => None,
        };
        app.attempts
            .lock()
            .map_err(|_| login_state_unavailable())?
            .finish(reservation, outcome, std::time::Instant::now());
        if outcome == Some(false) {
            tracing::warn!(client = %ip, "Login rejected");
        }
        result
    })
    .await?
}
#[derive(Deserialize)]
pub(crate) struct Registration {
    username: String,
    password: String,
    invite: String,
}

pub(crate) async fn register(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Registration>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    use crate::engine::invites;

    check_origin(&app, &headers)?;
    let ip = client_ip(&app.config, peer.ip(), &headers)
        .map_err(|message| error(StatusCode::BAD_REQUEST, message))?;
    app.attempts
        .lock()
        .map_err(|_| error(StatusCode::SERVICE_UNAVAILABLE, "Registration unavailable."))?
        .admit_registration(ip, std::time::Instant::now())
        .map_err(|message| error(StatusCode::TOO_MANY_REQUESTS, message))?;
    let digest = invites::parse(&input.invite)
        .ok_or_else(|| error(StatusCode::BAD_REQUEST, invites::INVALID_INVITE))?;
    if !valid_name(&input.username) {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid username."));
    }
    app.inspect_engine({
        let digest = digest.clone();
        move |engine, _| engine.check_registration_invite(&digest)
    })
    .await?;
    let permit = app.password_permit()?;
    super::admission::spawn_io(permit, async move {
        let hash =
            tokio::task::spawn_blocking(move || crate::engine::hash_password(&input.password))
                .await??;
        let ordering = app.mutations.metadata().await?;
        let pending = app
            .with_metadata(&ordering, move |engine| {
                engine.prepare_registration(&input.username, hash, &digest)
            })
            .await?;
        let pending = pending.save().await?;
        let changes = app.changes.clone();
        app.with_metadata(&ordering, move |engine| {
            engine.publish_metadata(pending)?;
            let _ = changes.send(Change::Metadata(engine.metadata_change()));
            Ok::<_, EngineError>(())
        })
        .await?;
        Ok((StatusCode::CREATED, Json(json!({ "ok": true }))))
    })
    .await?
}

fn login_state_unavailable() -> ApiError {
    error(
        StatusCode::SERVICE_UNAVAILABLE,
        "Login state unavailable; restart the service.",
    )
}
async fn login_inner(
    app: &App,
    headers: &HeaderMap,
    input: &Login,
    client: std::net::IpAddr,
) -> Result<Response, ApiError> {
    let (expected, store) = app
        .inspect_engine({
            let user = input.username.clone();
            move |engine, _| -> Result<_, ApiError> {
                Ok((
                    engine.password_hash(&user).map(str::to_owned),
                    engine.auth_store(),
                ))
            }
        })
        .await?;
    let valid = tokio::task::spawn_blocking({
        let password = input.password.clone();
        let expected = expected.clone();
        move || verify_login_password(&password, expected.as_deref())
    })
    .await?;
    if !valid {
        let event = crate::engine::AuthEvent::new(
            Some(&input.username),
            Some(client),
            crate::engine::AuthOutcome::Failure,
        );
        store.record(event).await?;
        return Err(error(
            StatusCode::UNAUTHORIZED,
            "Invalid username or password.",
        ));
    }
    let value = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let ordering = app.mutations.metadata().await?;
    let pending = app
        .with_metadata(&ordering, {
            let value = value.clone();
            let user = input.username.clone();
            let old = token(&app.config, headers).map(str::to_owned);
            let device = device_label(headers);
            move |engine| -> Result<_, ApiError> {
                engine
                    .prepare_login(
                        value,
                        &user,
                        expected.as_deref().ok_or_else(|| {
                            error(StatusCode::UNAUTHORIZED, "Invalid username or password.")
                        })?,
                        old.as_deref(),
                        crate::engine::AuthEvent::new(
                            Some(&user),
                            Some(client),
                            crate::engine::AuthOutcome::Success,
                        ),
                        device,
                    )
                    .map_err(ApiError::from)
            }
        })
        .await?;
    let pending = pending.save().await?;
    app.with_metadata(&ordering, move |engine| {
        engine.publish_sessions(pending).map_err(ApiError::from)
    })
    .await?;
    tracing::info!(user = %input.username, "Login succeeded");
    session_response(
        app,
        headers,
        &value,
        BROWSER_SESSION_SECONDS,
        json!({"ok":true}),
    )
}

fn session_response(
    app: &App,
    headers: &HeaderMap,
    value: &str,
    age: u32,
    body: serde_json::Value,
) -> Result<Response, ApiError> {
    let mut response = Json(body).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&request_cookie(app, value, age, headers)).map_err(|_| {
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Invalid session cookie configuration.",
            )
        })?,
    );
    Ok(response)
}

pub(crate) fn cookie(app: &App, value: &str, age: u32) -> String {
    format!(
        "{}={value}; HttpOnly; SameSite=Strict; Path={}; Max-Age={age}{}",
        cookie_name(&app.config),
        app.config.base_url,
        if app.config.production {
            "; Secure"
        } else {
            ""
        }
    )
}
fn request_cookie(app: &App, value: &str, age: u32, headers: &HeaderMap) -> String {
    let cookie = cookie(app, value, age);
    if app.config.production
        && headers
            .get("sec-fetch-site")
            .is_some_and(|value| value == "cross-site")
        && headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|origin| app.config.allows_origin(origin))
    {
        cookie.replace("SameSite=Strict", "SameSite=None")
    } else {
        cookie
    }
}
pub(crate) async fn logout(
    State(app): State<App>,
    peer: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    check_origin(&app, &headers)?;
    let client = peer.map(|axum::Extension(ConnectInfo(peer))| {
        client_ip(&app.config, peer.ip(), &headers).unwrap_or_else(|_| peer.ip().to_canonical())
    });
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        if let Some(token) = token(&app.config, &headers).map(str::to_owned) {
            let ordering = app.mutations.metadata().await?;
            let (user, pending) = app
                .with_metadata(&ordering, move |engine| -> Result<_, ApiError> {
                    let user = engine.session(&token);
                    let event = crate::engine::AuthEvent::new(
                        user.as_deref(),
                        client,
                        crate::engine::AuthOutcome::Logout,
                    );
                    Ok(engine.prepare_logout(&token, event))
                })
                .await?;
            if let Some(pending) = pending {
                let pending = pending.save().await?;
                let changes = app.changes.clone();
                app.with_metadata(&ordering, move |engine| -> Result<_, ApiError> {
                    engine.publish_sessions(pending)?;
                    if let Some(user) = user {
                        let _ = changes.send(Change::Account(user));
                    }
                    Ok(())
                })
                .await?;
            }
        }
        let mut response = Json(json!({"ok":true})).into_response();
        response.headers_mut().insert(
            header::SET_COOKIE,
            HeaderValue::from_str(&request_cookie(&app, "", 0, &headers)).map_err(|_| {
                error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Invalid session cookie configuration.",
                )
            })?,
        );
        Ok(response)
    })
    .await?
}
#[derive(Default, Deserialize)]
pub(crate) struct SnapshotQuery {
    room: Option<String>,
    colors: Option<u8>,
}
pub(crate) async fn me(
    State(app): State<App>,
    mut headers: HeaderMap,
    Query(query): Query<SnapshotQuery>,
) -> Result<Response, ApiError> {
    if machine(&headers) {
        return Ok(crate::bots::shared::me(app, headers).await.into_response());
    }
    check_read_origin(&app, &headers)?;
    let request_headers = headers.clone();
    if query
        .room
        .as_ref()
        .is_some_and(|view| view.chars().count() > 74)
    {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid room hint."));
    }
    if let Some(colors) = query.colors {
        match colors {
            0 => {
                headers.remove("x-chat-name-colors");
            }
            1 => {
                headers.insert("x-chat-name-colors", HeaderValue::from_static("1"));
            }
            _ => return Err(error(StatusCode::BAD_REQUEST, "Invalid color preference.")),
        }
    }
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let baseline =
            match super::snapshots::browser_baseline(&app, &headers, false, query.room).await {
                Ok(baseline) => baseline,
                Err(EngineError::Forbidden(_)) => {
                    return Err(app
                        .inspect_engine(move |engine, config| {
                            Ok::<_, ApiError>(session_error(engine, config, &request_headers))
                        })
                        .await?);
                }
                Err(cause) => return Err(cause.into()),
            };
        let session_headers = request_headers.clone();
        let (expires, session_id) = app
            .inspect_engine(move |engine, config| {
                let token = token(config, &session_headers).ok_or_else(expired_session)?;
                let session = engine.browser_session(token).ok_or_else(expired_session)?;
                let lease = offline_session_lease(config)?;
                Ok::<_, ApiError>((
                    session.offline_expires(crate::engine::media::timestamp(), lease),
                    browser_session_id(token),
                ))
            })
            .await?;
        let mut response = revalidation::response(
            &request_headers,
            Bytes::from(baseline.frame),
            baseline.etag,
            true,
        );
        response
            .headers_mut()
            .insert("x-chat-session-expires", HeaderValue::from(expires));
        response.headers_mut().insert(
            "x-chat-session-id",
            HeaderValue::try_from(session_id).map_err(|_| {
                error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Invalid session identifier.",
                )
            })?,
        );
        Ok(response)
    })
    .await?
}

pub(crate) async fn session_status(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_read_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let identity = authenticated_identity(&app, &headers).await?;
        app.inspect_engine(move |engine, config| {
            let session = token(config, &headers)
                .and_then(|token| engine.browser_session(token))
                .filter(|session| {
                    engine.active_account_id(&session.username) == Some(&identity.account)
                })
                .ok_or_else(expired_session)?;
            Ok(Json(json!({
                "ok": true,
                "account_id": identity.account,
                "keep_logged_in": session.keep_logged_in,
            })))
        })
        .await
    })
    .await?
}

#[derive(Deserialize)]
pub(crate) struct BackgroundSyncInput {
    resume: String,
    session_id: String,
    colors: Option<u8>,
    view: Option<String>,
    delta: Option<u8>,
}

pub(crate) async fn background_sync(
    State(app): State<App>,
    mut headers: HeaderMap,
    Json(query): Json<BackgroundSyncInput>,
) -> Result<Response, ApiError> {
    check_read_origin(&app, &headers)?;
    if uuid::Uuid::parse_str(&query.resume).is_err()
        || query.session_id.len() != 64
        || query.colors.is_some_and(|colors| colors > 1)
        || query.delta.is_some_and(|delta| delta > 1)
        || query
            .view
            .as_ref()
            .is_some_and(|view| view.chars().count() > 74)
    {
        return Err(error(StatusCode::BAD_REQUEST, "Invalid sync checkpoint."));
    }
    if query.colors == Some(1) {
        headers.insert("x-chat-name-colors", HeaderValue::from_static("1"));
    } else {
        headers.remove("x-chat-name-colors");
    }
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        authenticated_identity(&app, &headers).await?;
        if token(&app.config, &headers)
            .map(browser_session_id)
            .as_deref()
            != Some(query.session_id.as_str())
        {
            return Err(error(
                StatusCode::CONFLICT,
                "The signed-in session changed.",
            ));
        }
        let replay = super::snapshots::resume_background(
            &app,
            &headers,
            query.resume,
            query.view,
            query.delta == Some(1),
        )
        .await
        .map_err(|cause| match cause {
            EngineError::Forbidden(_) => expired_session(),
            cause => cause.into(),
        })?;
        use super::metrics::ReplayOutcome;
        let metrics = &app.admission.metrics;
        match replay {
            None => {
                let body = r#"{"status":"foreground"}"#;
                metrics.record_background_sync(ReplayOutcome::Foreground, body.len());
                Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
            }
            Some((frames, _)) if frames.is_empty() => {
                metrics.record_background_sync(ReplayOutcome::Unchanged, 0);
                Ok(StatusCode::NO_CONTENT.into_response())
            }
            Some((frames, resume)) => {
                let outcome = ReplayOutcome::for_frames(&frames);
                // Frame strings are already serialized by the shared replay path.
                let mut body = format!(r#"{{"status":"updated","resume":"{resume}","frames":["#);
                for (index, frame) in frames.iter().enumerate() {
                    if index > 0 {
                        body.push(',');
                    }
                    body.push_str(frame.as_str());
                }
                body.push_str("]}");
                metrics.record_background_sync(outcome, body.len());
                Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
            }
        }
    })
    .await?
}

fn expired_session() -> ApiError {
    error(StatusCode::UNAUTHORIZED, "Invalid or expired credential.")
}

fn session_error(engine: &Engine, config: &Config, headers: &HeaderMap) -> ApiError {
    if token(config, headers).is_some_and(|value| engine.remotely_revoked_device(value)) {
        ApiError::remote_signout()
    } else {
        expired_session()
    }
}

fn offline_session_lease(config: &Config) -> Result<u64, ApiError> {
    config
        .server
        .offline_session_lease_seconds()
        .map_err(|message| error(StatusCode::INTERNAL_SERVER_ERROR, &message))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SessionDuration {
    account_id: String,
    keep_logged_in: Option<bool>,
}

pub(crate) async fn update_session(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<SessionDuration>,
) -> Result<Response, ApiError> {
    check_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let identity = authenticated_identity(&app, &headers).await?;
        if identity.account != input.account_id {
            return Err(error(
                StatusCode::CONFLICT,
                "The signed-in account changed.",
            ));
        }
        let value = token(&app.config, &headers).ok_or_else(expired_session)?;
        let choice = input.keep_logged_in;
        let offline_lease_seconds = offline_session_lease(&app.config)?;
        let ordering = app.mutations.metadata().await?;
        let refresh = app
            .with_metadata(&ordering, {
                let value = value.to_owned();
                let device = device_label(&headers);
                move |engine| -> Result<_, ApiError> {
                    identity.verify(engine).map_err(|_| expired_session())?;
                    engine
                        .prepare_session_refresh(&value, choice, device, offline_lease_seconds)
                        .ok_or_else(expired_session)
                }
            })
            .await?;
        let body = json!({
            "ok": true,
            "expires": refresh.expires,
            "offline_expires": refresh.offline_expires,
            "session_id": browser_session_id(value),
        });
        let response = if refresh.keep_logged_in || choice.is_some() {
            session_response(&app, &headers, value, refresh.cookie_age, body)?
        } else {
            Json(body).into_response()
        };
        if let Some(pending) = refresh.write {
            let pending = pending.save().await?;
            app.with_metadata(&ordering, move |engine| engine.publish_sessions(pending))
                .await?;
        }
        Ok(response)
    })
    .await?
}

fn device_label(headers: &HeaderMap) -> Option<String> {
    let agent = headers.get(header::USER_AGENT)?.to_str().ok()?;
    let browser = [
        ("Edg", "Edge"),
        ("OPR/", "Opera"),
        ("SamsungBrowser/", "Samsung Internet"),
        ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"),
        ("Chrome/", "Chrome"),
        ("CriOS/", "Chrome"),
        ("Chromium/", "Chromium"),
        ("Safari/", "Safari"),
    ]
    .into_iter()
    .find_map(|(marker, name)| agent.contains(marker).then_some(name))
    .unwrap_or("Browser");
    let platform = [
        ("Android", "Android"),
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Windows", "Windows"),
        ("Macintosh", "macOS"),
        ("CrOS", "ChromeOS"),
        ("Linux", "Linux"),
    ]
    .into_iter()
    .find_map(|(marker, name)| agent.contains(marker).then_some(name));
    Some(platform.map_or_else(
        || browser.to_owned(),
        |platform| format!("{browser} on {platform}"),
    ))
}

pub(crate) async fn signed_in_devices(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_read_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let identity = authenticated_identity(&app, &headers).await?;
        app.inspect_engine(move |engine, config| {
            identity.verify(engine).map_err(|_| expired_session())?;
            let token = token(config, &headers).ok_or_else(expired_session)?;
            Ok(Json(json!({
                "account_id": identity.account,
                "devices": engine.signed_in_devices(&identity.user, token),
            })))
        })
        .await
    })
    .await?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RevokeDevice {
    account_id: String,
    device_id: String,
}

pub(crate) async fn revoke_device(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<RevokeDevice>,
) -> Result<Json<serde_json::Value>, ApiError> {
    check_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let identity = authenticated_identity(&app, &headers).await?;
        if identity.account != input.account_id {
            return Err(error(
                StatusCode::CONFLICT,
                "The signed-in account changed.",
            ));
        }
        let token = token(&app.config, &headers)
            .ok_or_else(expired_session)?
            .to_owned();
        let user = identity.user.clone();
        let ordering = app.mutations.metadata().await?;
        let pending = app
            .with_metadata(&ordering, move |engine| -> Result<_, ApiError> {
                identity.verify(engine).map_err(|_| expired_session())?;
                let event = crate::engine::AuthEvent::new(
                    Some(&identity.user),
                    None,
                    crate::engine::AuthOutcome::Logout,
                );
                Ok(
                    engine.prepare_device_logout(
                        &identity.user,
                        &token,
                        &input.device_id,
                        event,
                    )?,
                )
            })
            .await?;
        if let Some(pending) = pending {
            let pending = pending.save().await?;
            let changes = app.changes.clone();
            app.with_metadata(&ordering, move |engine| -> Result<_, EngineError> {
                engine.publish_sessions(pending)?;
                let _ = changes.send(Change::Account(user));
                Ok(())
            })
            .await?;
        }
        Ok(Json(json!({"ok":true})))
    })
    .await?
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "auth_transaction_tests.rs"]
mod transaction_tests;

#[cfg(test)]
#[allow(clippy::unwrap_used)] // Test assertions intentionally fail on invalid fixtures.
mod tests {
    use super::*;

    #[test]
    fn remote_client_cookies_require_an_explicit_origin_and_secure_transport() {
        let mut app = crate::web::tests::login_test_app();
        Arc::make_mut(&mut app.config).origins = vec!["https://ui.example.com".into()];
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, "https://ui.example.com".parse().unwrap());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(request_cookie(&app, "session", 43200, &headers).contains("SameSite=Strict"));
        Arc::make_mut(&mut app.config).production = true;
        let cookie = request_cookie(&app, "session", 43200, &headers);
        assert!(cookie.contains("SameSite=None"));
        assert!(cookie.ends_with("; Secure"));
        headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(request_cookie(&app, "session", 43200, &headers).contains("SameSite=Strict"));
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        headers.insert(header::ORIGIN, "https://evil.example.com".parse().unwrap());
        assert!(request_cookie(&app, "session", 43200, &headers).contains("SameSite=Strict"));
        assert!(request_cookie(&app, "", 0, &HeaderMap::new()).contains("SameSite=Strict"));
        Arc::make_mut(&mut app.config).origins = vec!["*".into()];
        headers.insert(
            header::ORIGIN,
            "https://another.example.com".parse().unwrap(),
        );
        assert!(request_cookie(&app, "session", 43200, &headers).contains("SameSite=None"));
        headers.insert(header::ORIGIN, "null".parse().unwrap());
        assert!(request_cookie(&app, "session", 43200, &headers).contains("SameSite=Strict"));
    }
    #[test]
    fn cookie_selection_enforces_host_prefix_and_rejects_duplicate_values_across_headers() {
        let mut config = Config {
            production: true,
            ..Config::default()
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "chat_session=shadow; __Host-chat_session=actual"
                .parse()
                .unwrap(),
        );
        assert_eq!(token(&config, &headers), Some("actual"));
        headers.insert(
            header::COOKIE,
            HeaderValue::from_bytes(b"foreign=\xff; __Host-chat_session=actual").unwrap(),
        );
        assert_eq!(token(&config, &headers), Some("actual"));
        headers.append(
            header::COOKIE,
            "__Host-chat_session=second".parse().unwrap(),
        );
        assert!(token(&config, &headers).is_none());
        headers.insert(header::COOKIE, "chat_session=legacy".parse().unwrap());
        assert!(token(&config, &headers).is_none());
        config.base_url = "/commonroom/".into();
        assert_eq!(token(&config, &headers), Some("legacy"));
        headers.insert(
            header::COOKIE,
            "chat_session=one; chat_session=two".parse().unwrap(),
        );
        assert!(token(&config, &headers).is_none());
        headers.insert(header::COOKIE, "chat_session=".parse().unwrap());
        assert!(token(&config, &headers).is_none());
        let mut app = crate::web::tests::login_test_app();
        config.base_url = "/".into();
        app.config = std::sync::Arc::new(config);
        let value = cookie(&app, "session", 43200);
        assert!(value.starts_with("__Host-chat_session="));
        assert!(value.contains("; Path=/;"));
        assert!(value.ends_with("; Secure"));
        assert!(!value.contains("Domain="));
    }
    #[test]
    fn dummy_login_hash_uses_the_same_work_parameters_as_real_passwords() {
        let real = crate::engine::hash_password("test-password").unwrap();
        let real = argon2::PasswordHash::new(&real).unwrap();
        let dummy = argon2::PasswordHash::new(DUMMY_PASSWORD_HASH).unwrap();
        assert_eq!(real.algorithm, dummy.algorithm);
        assert_eq!(real.version, dummy.version);
        assert_eq!(real.params, dummy.params);
        assert_eq!(real.hash.unwrap().len(), dummy.hash.unwrap().len());
        assert!(!verify_login_password("test-password", None));
        assert!(!verify_login_password(
            "wrong-password",
            Some(&real.to_string())
        ));
        assert!(verify_login_password(
            "test-password",
            Some(&real.to_string())
        ));
    }
}
