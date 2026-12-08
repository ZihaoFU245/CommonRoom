mod cleanup;
#[cfg(test)]
pub(super) use cleanup::cleanup;
pub(crate) use cleanup::start_cleanup;

use super::*;
use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::Redirect,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Upload {
    conversation_id: String,
    filename: String,
    size: u64,
    #[serde(default)]
    hints: std::collections::BTreeMap<String, String>,
}

fn storage(app: &App) -> Result<std::sync::Arc<crate::media::MediaStorage>, ApiError> {
    app.media.clone().ok_or_else(|| {
        error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Media uploads are not configured.",
        )
    })
}
fn invalid(message: &str) -> ApiError {
    error(StatusCode::BAD_REQUEST, message)
}

/// Explicit service caller. Browser handlers cannot opt into machine authentication
/// merely by receiving an Authorization header.
#[derive(Clone)]
pub(crate) enum Access {
    Browser(HeaderMap),
    Bot {
        context: crate::bots::auth::Context,
        operation: &'static str,
    },
}
#[derive(Clone)]
pub(super) struct Identity {
    pub user: String,
    pub account: String,
    access: Access,
    config: Arc<Config>,
}
impl Access {
    fn user(&self, engine: &Engine, config: &Config) -> Result<String, ApiError> {
        match self {
            Self::Browser(access) => auth::identity(engine, config, access)
                .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Invalid or expired session.")),
            Self::Bot { context, operation } => {
                context.permits(engine, operation, crate::bots::auth::Scope::Global)?;
                context.user(engine).map_err(ApiError::from)
            }
        }
    }
}

/// Resolve one shared browser route for either a session or a v2 worker.
/// Browser Origin rules stay browser-only; machine callers already negotiated
/// the version header in the outer middleware.
pub(crate) async fn request_access(
    app: &App,
    headers: &HeaderMap,
    operation: &'static str,
    read: bool,
) -> Result<Access, ApiError> {
    if auth::machine(headers) {
        let context = crate::bots::auth::Context::authenticate_async(app, headers)
            .await
            .map_err(ApiError::from)?;
        app.inspect_engine({
            let context = context.clone();
            move |engine, _| context.permits(engine, operation, crate::bots::auth::Scope::Global)
        })
        .await?;
        Ok(Access::Bot { context, operation })
    } else {
        if read {
            security::check_read_origin(app, headers)?;
        } else {
            security::check_origin(app, headers)?;
        }
        Ok(Access::Browser(headers.clone()))
    }
}
impl Identity {
    pub(super) fn permit_library(&self, engine: &Engine) -> Result<(), ApiError> {
        verify_identity(self, engine)?;
        if let Access::Bot { context, .. } = &self.access {
            use crate::bots::auth::Scope;
            for op in ["read", "library"] {
                context.permits(engine, op, Scope::Global)?;
            }
            if self.conversation_scope(engine)?.is_some() {
                return Err(error(
                    StatusCode::FORBIDDEN,
                    "Library access requires an account-wide worker.",
                ));
            }
        }
        Ok(())
    }

    pub(super) fn expires_at(&self, engine: &Engine) -> Result<u64, ApiError> {
        match &self.access {
            Access::Browser(headers) => {
                auth::token(&self.config, headers).and_then(|token| engine.session_expires(token))
            }
            Access::Bot { context, .. } => context.metadata(engine)?.expires,
        }
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Credential expired."))
    }

    pub(super) fn permit_conversation(&self, engine: &Engine, id: &str) -> Result<(), ApiError> {
        if let Access::Bot { context, operation } = &self.access {
            if id == "@library" && *operation == "media_upload" {
                return self.permit_library(engine);
            }
            context.permits(
                engine,
                operation,
                crate::bots::auth::Scope::Conversation(id),
            )?;
            if *operation == "media_upload" {
                for op in ["read", "send"] {
                    context.permits(engine, op, crate::bots::auth::Scope::Conversation(id))?;
                }
            }
        }
        Ok(())
    }
    pub(super) fn media_read_scopes(
        &self,
        engine: &Engine,
    ) -> Result<(Vec<String>, bool), ApiError> {
        verify_identity(self, engine)?;
        Ok((
            engine
                .library_read_scopes(&self.user)
                .into_iter()
                .filter(|id| self.permit_conversation(engine, id).is_ok())
                .collect(),
            self.conversation_scope(engine)?.is_none(),
        ))
    }
    pub(super) fn conversation_scope<'a>(
        &self,
        engine: &'a Engine,
    ) -> Result<Option<&'a std::collections::BTreeSet<String>>, ApiError> {
        match &self.access {
            Access::Browser(_) => Ok(None),
            Access::Bot { context, .. } => Ok(context.metadata(engine)?.conversations.as_ref()),
        }
    }
}
pub(super) async fn native_context(
    app: &App,
    access: Access,
) -> Result<(Identity, crate::engine::MediaStore), ApiError> {
    if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Server is shutting down.",
        ));
    }
    let config = app.config.clone();
    app.inspect_engine(move |engine, _| {
        let user = access.user(engine, &config)?;
        let account = engine
            .active_account_id(&user)
            .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Account unavailable."))?
            .to_owned();
        Ok((
            Identity {
                user,
                account,
                access,
                config,
            },
            engine.media_store(),
        ))
    })
    .await
}
pub(super) fn verify_identity(identity: &Identity, engine: &Engine) -> Result<(), ApiError> {
    if identity.access.user(engine, &identity.config)? != identity.user
        || engine.active_account_id(&identity.user) != Some(identity.account.as_str())
    {
        return Err(error(StatusCode::UNAUTHORIZED, "Account unavailable."));
    }
    Ok(())
}
async fn native_media<T: Send + 'static>(
    app: &App,
    access: &Access,
    id: String,
    missing: &'static str,
    inspect: impl FnOnce(&Engine, &Identity, crate::engine::MediaRead) -> Result<T, ApiError>
    + Send
    + 'static,
) -> Result<T, ApiError> {
    let permit = app.io_permit()?;
    let app = app.clone();
    let access = access.clone();
    super::admission::spawn_io(permit, async move {
        let (identity, store) = native_context(&app, access).await?;
        let _ordering = app.mutations.conversation(format!("@asset:{id}")).await?;
        let library = store
            .load(&id)
            .await
            .map_err(|cause| super::error::hidden(cause, missing))?
            .0
            .conversation
            == "@library";
        let (scopes, independent) = app
            .inspect_engine({
                let identity = identity.clone();
                move |engine, _| {
                    if library {
                        identity.media_read_scopes(engine)
                    } else {
                        verify_identity(&identity, engine)?;
                        Ok((Vec::new(), identity.conversation_scope(engine)?.is_none()))
                    }
                }
            })
            .await?;
        let row = store
            .read_batch(
                &[id],
                if independent { &identity.account } else { "" },
                &scopes,
            )
            .await
            .map_err(|cause| super::error::hidden(cause, missing))?
            .pop()
            .ok_or_else(|| error(StatusCode::NOT_FOUND, missing))?;
        app.inspect_engine(move |engine, _| {
            verify_identity(&identity, engine)?;
            if row.media.conversation != "@library" {
                identity.permit_conversation(engine, &row.media.conversation)?;
            }
            inspect(engine, &identity, row)
        })
        .await
    })
    .await?
}
async fn owner(
    app: &App,
    access: &Access,
    id: String,
) -> Result<crate::engine::media::Media, ApiError> {
    native_media(
        app,
        access,
        id,
        "Upload not found.",
        |engine, identity, row| {
            if row.media.conversation == "@library" {
                identity.permit_conversation(engine, "@library")?;
            }
            engine.authorize_media_owner(&identity.user, &row.media, row.attached)?;
            Ok(row.media)
        },
    )
    .await
}
enum MediaMutation {
    Ready(
        crate::engine::media::Media,
        tokio::sync::OwnedMutexGuard<()>,
    ),
    Abandon(String),
}
async fn mutate(app: &App, access: &Access, mutation: MediaMutation) -> Result<(), ApiError> {
    let permit = app.io_permit()?;
    let app = app.clone();
    let access = access.clone();
    super::admission::spawn_io(permit, async move {
        let (identity, store) = native_context(&app, access).await?;
        let ordering = app.mutations.conversations(vec![]).await?;
        let id = match &mutation {
            MediaMutation::Ready(media, _) => &media.id,
            MediaMutation::Abandon(id) => id,
        };
        let (current, attached) = store.load(id).await?;
        let mutation = app
            .with_conversation(&ordering, {
                let identity = identity.clone();
                move |engine| -> Result<_, ApiError> {
                    verify_identity(&identity, engine)?;
                    identity.permit_conversation(engine, &current.conversation)?;
                    match &mutation {
                        MediaMutation::Ready(_, _) => {
                            engine.authorize_media_owner(&identity.user, &current, attached)?;
                            if current.ready {
                                return Err(crate::engine::EngineError::Conflict(
                                    "Upload already completed.".into(),
                                )
                                .into());
                            }
                        }
                        MediaMutation::Abandon(_) => {
                            engine.authorize_media_abandon(&identity.user, &current)?
                        }
                    }
                    Ok(mutation)
                }
            })
            .await?;
        // Keep finalization exclusive until accepted database work finishes,
        // even if cancellation drops the outer HTTP future.
        let _object_lock = match mutation {
            MediaMutation::Ready(media, lock) => {
                store.ready(&media).await?;
                if media.conversation == "@library" {
                    let _ = app.changes.send(Change::Media(
                        Some(identity.account.clone()),
                        Some(media.id.clone()),
                    ));
                }
                Some(lock)
            }
            MediaMutation::Abandon(id) => {
                store.abandon(&id, &identity.account).await?;
                None
            }
        };
        app.with_conversation(&ordering, move |engine| verify_identity(&identity, engine))
            .await
    })
    .await?
}
async fn reserve(
    app: &App,
    identity: Identity,
    input: Upload,
) -> Result<crate::engine::media::Media, ApiError> {
    let permit = app.io_permit()?;
    let app = app.clone();
    super::admission::spawn_io(permit, async move {
        let id = app
            .inspect_engine({
                let identity = identity.clone();
                let target = input.conversation_id.clone();
                let filename = input.filename.clone();
                let hints = input.hints.clone();
                move |engine, _| -> Result<_, ApiError> {
                    verify_identity(&identity, engine)?;
                    let id = engine.validate_media_target(
                        &identity.user,
                        &target,
                        &filename,
                        input.size,
                        &hints,
                    )?;
                    identity.permit_conversation(engine, &id)?;
                    Ok(id)
                }
            })
            .await?;
        let ordering = app.mutations.conversation(id.clone()).await?;
        let pending = app
            .with_conversation(&ordering, {
                let identity = identity.clone();
                move |engine| -> Result<_, ApiError> {
                    verify_identity(&identity, engine)?;
                    identity.permit_conversation(engine, &id)?;
                    let pending = engine.prepare_media_allocation(
                        &identity.user,
                        &input.conversation_id,
                        &input.filename,
                        input.size,
                        input.hints,
                    )?;
                    if pending.media.conversation != id {
                        return Err(crate::engine::EngineError::Conflict(
                            "Upload target changed; retry reservation.".into(),
                        )
                        .into());
                    }
                    Ok(pending)
                }
            })
            .await?;
        let committed = pending.save().await?;
        app.with_conversation(&ordering, move |engine| -> Result<_, ApiError> {
            let media = engine.publish_media_allocation(committed)?;
            verify_identity(&identity, engine)?;
            identity.permit_conversation(engine, &media.conversation)?;
            Ok(media)
        })
        .await
    })
    .await?
}
fn media_json(app: &App, media: &crate::engine::media::Media) -> Json<serde_json::Value> {
    Json(
        json!({"media_id":media.id,"path":format!("{}api/media/{}/file",app.config.base_url,media.id),"content_type":media.content_type,"size":media.size,"filename":media.filename}),
    )
}
pub(super) fn storage_failure(failure: crate::media::StorageError) -> ApiError {
    let status = match failure {
        crate::media::StorageError::Invalid(_) => StatusCode::BAD_REQUEST,
        crate::media::StorageError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
    };
    error(status, failure.message())
}

pub(crate) async fn config_as(
    State(app): State<App>,
    access: Access,
) -> Result<Json<serde_json::Value>, ApiError> {
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let (identity, store) = native_context(&app, access).await?;
        store.health().await?;
        let enabled = app.media.is_some();
        app.inspect_engine(move |engine, config| {
            verify_identity(&identity, engine)?;
            Ok(Json(
                json!({"enabled":enabled,"max_size":config.media.max_size}),
            ))
        })
        .await
    })
    .await?
}

pub(crate) async fn allocate_as(
    State(app): State<App>,
    access: Access,
    Json(input): Json<Upload>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let permit = app.io_permit()?;
    let worker = app.clone();
    let (storage, identity, input) = super::admission::spawn_io(permit, async move {
        let (identity, store) = native_context(&worker, access).await?;
        let storage = storage(&worker)?;
        let input = worker
            .inspect_engine({
                let identity = identity.clone();
                move |engine, _| -> Result<_, ApiError> {
                    verify_identity(&identity, engine)?;
                    let id = engine.validate_media_target(
                        &identity.user,
                        &input.conversation_id,
                        &input.filename,
                        input.size,
                        &input.hints,
                    )?;
                    identity.permit_conversation(engine, &id)?;
                    Ok(input)
                }
            })
            .await?;
        store.health().await?;
        Ok::<_, ApiError>((storage, identity, input))
    })
    .await??;
    // Live probe deliberately preserves rejection before reserving offline uploads.
    storage
        .check_reachable()
        .await
        .map_err(|e| error(StatusCode::SERVICE_UNAVAILABLE, &e))?;
    let media = reserve(&app, identity, input).await?;
    let hint_headers = crate::media::hint_headers(&media.hints).map_err(|e| invalid(&e))?;
    let mut upload_headers = hint_headers
        .iter()
        .map(|(key, value)| {
            value
                .to_str()
                .map(|value| (key.as_str().to_owned(), value.to_owned()))
                .map_err(|_| invalid("Invalid hint value."))
        })
        .collect::<Result<std::collections::BTreeMap<_, _>, _>>()?;
    upload_headers.insert("Content-Type".into(), "application/octet-stream".into());
    let url = storage
        .upload_url_with_hints(&media.id, media.size, hint_headers)
        .await
        .map_err(|cause| {
            tracing::warn!(media_id = %media.id, error = %cause, "Upload signing failed");
            error(StatusCode::SERVICE_UNAVAILABLE, "Cannot sign upload URL.")
        })?;
    Ok(Json(
        json!({"media_id":media.id,"upload":{"method":"PUT","url":url,"headers":upload_headers,"expires_in":300}}),
    ))
}

pub(crate) async fn complete_as(
    State(app): State<App>,
    access: Access,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let storage = storage(&app)?;
    // Authenticate before taking an object lock; recheck after it is acquired.
    owner(&app, &access, id.clone()).await?;
    let object_lock = storage
        .lock_media(&id)
        .map_err(|e| error(StatusCode::SERVICE_UNAVAILABLE, &e))?;
    let mut media = owner(&app, &access, id).await?;
    if !media.ready {
        tokio::time::timeout(
            std::time::Duration::from_secs(100),
            storage.finalize(&mut media),
        )
        .await
        .map_err(|_| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Media verification timed out; retry completion.",
            )
        })?
        .map_err(storage_failure)?;
        mutate(
            &app,
            &access,
            MediaMutation::Ready(media.clone(), object_lock),
        )
        .await?;
    }
    Ok(media_json(&app, &media))
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct MediaInfoQuery {
    #[serde(default)]
    include_expired: bool,
}
pub(crate) async fn info_as(
    State(app): State<App>,
    access: Access,
    Path(id): Path<String>,
    Query(options): Query<MediaInfoQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let media = native_media(
        &app,
        &access,
        id,
        "Attachment not found.",
        move |engine, identity, row| {
            engine
                .authorize_media_read(
                    &identity.user,
                    &row.media,
                    row.attached,
                    options.include_expired,
                )
                .map_err(|cause| super::error::hidden(cause, "Attachment not found."))?;
            Ok(row.media)
        },
    )
    .await?;
    let Json(mut value) = media_json(&app, &media);
    if media.conversation == "@library" {
        value["library"] = json!(true);
        value["unavailable"] = json!(!media.ready || media.deleting || media.deleted);
    }
    value["expires"] = json!(media.expires);
    value["expired"] = json!(
        media
            .expires
            .is_some_and(|time| time <= crate::engine::media::timestamp())
    );
    Ok(Json(value))
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Download {
    #[serde(default)]
    download: bool,
}
pub(crate) async fn download_as(
    State(app): State<App>,
    access: Access,
    Path(id): Path<String>,
    Query(options): Query<Download>,
) -> Result<Redirect, ApiError> {
    let url = download_url_as(&app, access, id, options).await?;
    Ok(Redirect::temporary(&url))
}

pub(crate) async fn download_url_as(
    app: &App,
    access: Access,
    id: String,
    options: Download,
) -> Result<String, ApiError> {
    let storage = storage(app)?;
    let ticket = native_media(
        app,
        &access,
        id,
        "Attachment not found.",
        |engine, identity, row| {
            engine
                .prepare_media_download_record(&identity.user, row.media, row.attached)
                .map_err(|cause| super::error::hidden(cause, "Attachment not found."))
        },
    )
    .await?;
    let url = storage
        .download_url(&ticket.media, options.download)
        .await
        .map_err(|cause| {
            tracing::warn!(media_id = %ticket.media.id, error = %cause, "Download signing failed");
            error(StatusCode::SERVICE_UNAVAILABLE, "Cannot sign download URL.")
        })?;
    native_media(
        app,
        &access,
        ticket.media.id.clone(),
        "Attachment not found.",
        move |engine, identity, row| {
            engine
                .validate_media_download_record(&identity.user, &ticket, &row.media, row.attached)
                .map_err(|cause| super::error::hidden(cause, "Attachment not found."))
        },
    )
    .await?;
    Ok(url)
}

pub(crate) async fn abandon_as(
    State(app): State<App>,
    access: Access,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    mutate(&app, &access, MediaMutation::Abandon(id)).await?;
    Ok(Json(json!({"ok":true})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "media_tests.rs"]
pub(crate) mod tests;

pub(crate) async fn config(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let access = request_access(&app, &headers, "read", true).await?;
    let Json(value) = config_as(State(app), access).await?;
    revalidation::json(&headers, &value, false)
}

pub(crate) async fn allocate(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Upload>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = request_access(&app, &headers, "media_upload", false).await?;
    allocate_as(State(app), access, Json(input)).await
}

pub(crate) async fn complete(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = request_access(&app, &headers, "media_upload", false).await?;
    complete_as(State(app), access, Path(id)).await
}

pub(crate) async fn abandon(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = request_access(&app, &headers, "media_upload", false).await?;
    abandon_as(State(app), access, Path(id)).await
}

pub(crate) async fn download(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(options): Query<Download>,
) -> Result<Redirect, ApiError> {
    let access = request_access(&app, &headers, "read", true).await?;
    download_as(State(app), access, Path(id), Query(options)).await
}

pub(crate) async fn info(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(options): Query<MediaInfoQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = request_access(&app, &headers, "read", true).await?;
    info_as(State(app), access, Path(id), Query(options)).await
}

pub(crate) async fn link(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(options): Query<Download>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let access = request_access(&app, &headers, "read", true).await?;
    let url = download_url_as(&app, access, id, options).await?;
    Ok(Json(json!({"url":url})))
}
