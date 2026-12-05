//! V1 HTTP transport; mutations use stable IDs and typed engine errors.
use super::{
    auth::Context,
    error::{Code, Error},
    models,
};
use crate::{
    engine::{HistoryRange, authorization::Action},
    web::{App, Change},
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Query, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn routes(registry: &mut crate::web::metrics::Registry) -> Router<App> {
    let mut path = |path| registry.register("/api/bot/v1", path);
    Router::new()
        .nest(
            "/api/bot/v1",
            Router::new()
                .route(path("/me"), get(me))
                .route(path("/credentials"), post(credential))
                .route(path("/conversations"), post(conversation))
                .route(
                    path("/commands"),
                    get(super::control::commands).merge(post(super::control::command).layer(
                        axum::extract::DefaultBodyLimit::max(crate::limits::BOT_TEXT_BODY_BYTES),
                    )),
                )
                .route(
                    path("/commands/receipts/{key}"),
                    get(super::control::command_receipt),
                )
                .route(
                    path("/message-context"),
                    get(super::control::message_context),
                )
                .route(path("/history"), get(history))
                .route(
                    path("/messages"),
                    post(message).layer(axum::extract::DefaultBodyLimit::max(
                        crate::limits::BOT_TEXT_BODY_BYTES,
                    )),
                )
                .route(path("/read"), post(read))
                .route(path("/reactions"), put(react))
                .route(path("/ws"), get(upgrade))
                .route(path("/schema"), get(schema))
                .route(path("/bot-commands"), get(super::media::bot_commands))
                .route(path("/library"), get(super::media::library_list))
                .route(path("/library/{id}"), post(super::media::library_change))
                .route(path("/media/resolve"), post(super::media::media_resolve))
                .route(path("/media/{id}/link"), get(super::media::media_link))
                .route(path("/avatars/{id}/link"), get(super::media::avatar_link))
                .route(path("/media/config"), get(super::media::media_config))
                .route(path("/media/uploads"), post(super::media::media_allocate))
                .route(
                    path("/media/uploads/{id}/complete"),
                    post(super::media::media_complete),
                )
                .route(
                    path("/media/uploads/{id}/abandon"),
                    post(super::media::media_abandon),
                )
                .route(path("/media/{id}/info"), get(super::media::media_info))
                .route(path("/media/{id}/file"), get(super::media::media_download))
                .route(path("/avatars"), post(super::media::avatar_set))
                .route(
                    path("/avatars/uploads"),
                    post(super::media::avatar_allocate),
                )
                .route(
                    path("/avatars/uploads/{id}/complete"),
                    post(super::media::avatar_complete),
                )
                .route(path("/avatars/{id}/info"), get(super::media::avatar_info))
                .route(
                    path("/avatars/{id}/file"),
                    get(super::media::avatar_download),
                )
                .route(path("/color"), post(super::media::color_set)),
        )
        .layer(axum::extract::DefaultBodyLimit::max(
            crate::limits::BOT_BODY_BYTES,
        ))
}

#[cfg(test)]
fn authenticate(app: &App, headers: &HeaderMap) -> Result<Context, Error> {
    Context::authenticate(app, headers)
}
async fn me(State(app): State<App>, headers: HeaderMap) -> Result<Response, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = app
            .inspect_engine(move |engine, _| Context::from_headers(engine, &headers))
            .await?;
        let value = crate::web::snapshots::bot_value_async(&app, &context).await?;
        Ok((
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            Bytes::from(value),
        )
            .into_response())
    })
    .await
    .map_err(Error::storage)?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryQuery {
    conversation_id: String,
    start: Option<u64>,
    end: Option<u64>,
    before: Option<u64>,
    after: Option<u64>,
    around: Option<u64>,
    message_id: Option<String>,
    limit: Option<usize>,
    content_revision: Option<u64>,
}
async fn history(
    State(app): State<App>,
    headers: HeaderMap,
    Query(input): Query<HistoryQuery>,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        history_value(&app, headers, input).await
    })
    .await
    .map_err(Error::storage)?
}
async fn history_value(
    app: &App,
    headers: HeaderMap,
    input: HistoryQuery,
) -> Result<Json<Value>, Error> {
    if input.limit.is_some_and(|limit| limit > 100) {
        return Err(Error::new(
            Code::InvalidRequest,
            "History limit is at most 100.",
        ));
    }
    let mut range = HistoryRange {
        start: input.start,
        end: input.end,
        before: input.before,
        after: input.after,
        around: input.around,
        limit: input.limit,
    };
    range
        .validate()
        .map_err(|e| Error::new(Code::InvalidRequest, e))?;
    let (context, revision, store) = app
        .inspect_engine({
            let id = input.conversation_id.clone();
            move |engine, _| -> Result<_, Error> {
                let context = Context::from_headers(engine, &headers)?;
                let user = context.user(engine)?;
                context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&id))?;
                let target = engine.bot_target(&user, &id, Action::Read)?;
                Ok((context, target.revision, engine.history_store().clone()))
            }
        })
        .await?;
    if input
        .content_revision
        .is_some_and(|expected| expected != revision)
    {
        return Err(Error::new(
            Code::Conflict,
            "Content revision changed; rescan history.",
        ));
    }
    if let Some(message_id) = input.message_id {
        if !models::valid_id(&message_id) {
            return Err(Error::new(Code::InvalidRequest, "Invalid message ID."));
        }
        if input.start.is_some()
            || input.end.is_some()
            || input.before.is_some()
            || input.after.is_some()
            || input.around.is_some()
        {
            return Err(Error::new(
                Code::InvalidRequest,
                "message_id cannot combine with sequence bounds.",
            ));
        }
        let message = store
            .locate_async(&message_id)
            .await
            .map_err(Error::storage)?
            .filter(|(id, _)| id == &input.conversation_id)
            .map(|(_, message)| message)
            .ok_or_else(|| {
                Error::new(
                    Code::NotFound,
                    "Message is not retained in this conversation.",
                )
            })?;
        range.around = Some(message.sequence);
    }
    let page = store
        .page_checked_async(&input.conversation_id, revision, range, "")
        .await;
    store
        .ensure_available_async()
        .await
        .map_err(Error::storage)?;
    app.inspect_engine(move |engine, _| -> Result<_, Error> {
            let user = context.user(engine)?;
            context.permits(engine,"read",crate::bots::auth::Scope::Conversation(&input.conversation_id))?;
            if engine.bot_target(&user,&input.conversation_id,Action::Read)?.revision != revision {
                return Err(Error::new(Code::Conflict,"History changed; retry the page."));
            }
            let page = page.map_err(|error|match error {
                crate::engine::HistoryError::Changed => Error::new(Code::Conflict,"History changed; retry the page."),
                crate::engine::HistoryError::InvalidRange(error) => Error::new(Code::InvalidRequest,error),
                crate::engine::HistoryError::Unavailable(error) => Error::storage(error),
            })?;
            Ok(Json(json!({"conversation_id":input.conversation_id,"messages":page.messages.iter().map(models::message_json).collect::<Vec<_>>(),"content_revision":page.revision,"has_before":page.has_before,"has_after":page.has_after})))
        }).await
}
pub(super) fn admit(
    engine: &mut crate::engine::Engine,
    context: &Context,
) -> Result<String, Error> {
    let user = context.user(engine)?;
    engine
        .admit_bot_account(&context.account)
        .map_err(|e| Error::new(Code::RateLimited, e))?;
    Ok(user)
}
async fn message(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<models::MessageInput>,
) -> Result<Json<Value>, Error> {
    let key = idempotency_key(&headers)?;
    super::mutations::message(app, headers, input, key)
        .await
        .map(Json)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    conversation_id: String,
    through: u64,
    acknowledge_shared_unread: bool,
}
async fn read(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Read>,
) -> Result<Json<Value>, Error> {
    super::mutations::read(
        app,
        headers,
        input.conversation_id,
        input.through,
        input.acknowledge_shared_unread,
    )
    .await
    .map(Json)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reaction {
    conversation_id: String,
    message_id: String,
    reaction: String,
    active: bool,
}
async fn react(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Reaction>,
) -> Result<Json<Value>, Error> {
    if input.reaction.trim() != input.reaction
        || input.reaction.is_empty()
        || input.reaction.chars().count() > crate::limits::MAX_REACTION_CHARS
        || input.reaction.chars().any(char::is_control)
    {
        return Err(Error::new(
            Code::InvalidRequest,
            "Reactions support 1–128 characters without controls.",
        ));
    }
    super::mutations::reaction(
        app,
        headers,
        input.conversation_id,
        input.message_id,
        input.reaction,
        input.active,
    )
    .await
    .map(Json)
}
async fn credential(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<models::CredentialInput>,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_issuer_async(&app, &headers).await?;
        let ordering = app.mutations.metadata().await?;
        let (result, pending) = app
            .with_metadata(&ordering, {
                let context = context.clone();
                move |engine| {
                    context.issuer(engine)?;
                    engine
                        .admit_bot_account(&context.account)
                        .map_err(|cause| Error::new(Code::RateLimited, cause))?;
                    engine.prepare_bot_credential(&context, input)
                }
            })
            .await?;
        let pending = pending.save().await?;
        let changes = app.changes.clone();
        app.with_metadata(&ordering, move |engine| -> Result<_, Error> {
            let delivery = context.issuer(engine);
            engine.publish_metadata(pending)?;
            let _ = changes.send(Change::Metadata(engine.metadata_change()));
            delivery?;
            Ok(Json(result))
        })
        .await
    })
    .await
    .map_err(Error::storage)?
}
async fn conversation(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<models::ConversationInput>,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_async(&app, &headers).await?;
        let ordering = app.mutations.metadata().await?;
        let (id, pending, store) = app
            .with_metadata(&ordering, {
                let context = context.clone();
                move |engine| -> Result<_, Error> {
                    let user = admit(engine, &context)?;
                    context.permits(engine, "create", crate::bots::auth::Scope::Global)?;
                    if context.metadata(engine)?.conversations.is_some() {
                        return Err(Error::new(
                            Code::Forbidden,
                            "Creation requires an account-wide credential.",
                        ));
                    }
                    let (id, pending) = engine.prepare_bot_conversation(&user, input)?;
                    Ok((id, pending, engine.auth_store()))
                }
            })
            .await?;
        if let Some(pending) = pending {
            let pending = pending.save().await?;
            let changes = app.changes.clone();
            app.with_metadata(&ordering, move |engine| -> Result<_, Error> {
                let delivery = context.user(engine);
                engine.publish_metadata(pending)?;
                let _ = changes.send(Change::Metadata(engine.metadata_change()));
                delivery?;
                Ok(Json(json!({"conversation_id":id})))
            })
            .await
        } else {
            store.health().await?;
            app.with_metadata(&ordering, move |engine| -> Result<_, Error> {
                context.user(engine)?;
                Ok(Json(json!({"conversation_id":id})))
            })
            .await
        }
    })
    .await
    .map_err(Error::storage)?
}

async fn upgrade(
    State(app): State<App>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    super::socket::upgrade(app, headers, ws).await
}

pub(super) fn idempotency_key(headers: &HeaderMap) -> Result<String, Error> {
    let mut values = headers.get_all("idempotency-key").iter();
    let key = values.next().and_then(|v| v.to_str().ok()).filter(|key| {
        !key.is_empty()
            && key.len() <= 128
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
    });
    match key {
        Some(key) if values.next().is_none() => Ok(key.into()),
        _ => Err(Error::new(
            Code::InvalidRequest,
            "One Idempotency-Key of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens is required.",
        )),
    }
}
async fn schema(State(app): State<App>, headers: HeaderMap) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let _context = Context::authenticate_async(&app, &headers).await?;
        serde_json::from_str(include_str!("../../../docs/bot-v1.schema.json"))
            .map(Json)
            .map_err(Error::storage)
    })
    .await
    .map_err(Error::storage)?
}

// Catch framework and ingress errors without exposing parser text or depending
// on human-readable strings. Domain responses already carry their typed code.
pub(crate) async fn contract(
    State(app): State<App>,
    request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    let base = format!("{}api/bot/v1", app.config.base_url);
    let versioned = request.uri().path() == base || request.uri().path().starts_with(&(base + "/"));
    let mut response = next.run(request).await;
    if !versioned {
        return response;
    }
    if response.status().is_client_error() || response.status().is_server_error() {
        let (parts, body) = response.into_parts();
        let bytes = axum::body::to_bytes(body, 65536).await.unwrap_or_default();
        let typed =
            serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| v["error"]["code"].is_string());
        response = if typed {
            Response::from_parts(parts, axum::body::Body::from(bytes))
        } else {
            let code = match parts.status {
                StatusCode::UNAUTHORIZED => Code::Unauthorized,
                StatusCode::FORBIDDEN => Code::Forbidden,
                StatusCode::NOT_FOUND => Code::NotFound,
                StatusCode::METHOD_NOT_ALLOWED => Code::MethodNotAllowed,
                StatusCode::TOO_MANY_REQUESTS => Code::RateLimited,
                StatusCode::PAYLOAD_TOO_LARGE => Code::PayloadTooLarge,
                StatusCode::BAD_REQUEST
                | StatusCode::UNSUPPORTED_MEDIA_TYPE
                | StatusCode::UNPROCESSABLE_ENTITY => Code::InvalidRequest,
                _ => Code::Unavailable,
            };
            let mut result = Error::new(
                code,
                parts.status.canonical_reason().unwrap_or("Request failed."),
            )
            .into_response();
            // Keep ingress security headers and the framework's precise 400/422 status.
            *result.status_mut() = parts.status;
            for (name, value) in &parts.headers {
                if name != axum::http::header::CONTENT_LENGTH
                    && name != axum::http::header::CONTENT_TYPE
                {
                    result.headers_mut().insert(name, value.clone());
                }
            }
            result
        };
    }
    response
        .headers_mut()
        .insert("bot-api-version", axum::http::HeaderValue::from_static("1"));
    response
}
#[cfg(test)]
#[allow(clippy::unwrap_used)]
#[path = "tests/mod.rs"]
mod tests;
