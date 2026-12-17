//! Machine-only HTTP operations that remain under `/api/bot/`: provisioning,
//! conversation creation, native commands, verified source context and schema.
use super::{
    auth::Context,
    error::{Code, Error},
    models,
};
use crate::web::{App, Change};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde_json::{Value, json};

pub(super) fn routes(registry: &mut crate::web::metrics::Registry) -> Router<App> {
    let mut route = |path, methods: &[Method]| {
        registry.register_bot(path, methods, super::version::Access::BotOnly)
    };
    Router::new()
        .route(
            route("/api/bot/credentials", &[Method::POST, Method::DELETE]),
            post(credential).delete(clear_credentials),
        )
        .route(
            route("/api/bot/credentials/capabilities", &[Method::GET]),
            get(credential_capabilities),
        )
        .route(
            route("/api/bot/credentials/{id}", &[Method::DELETE]),
            delete(revoke_credential),
        )
        .route(
            route("/api/bot/conversations", &[Method::POST]),
            post(conversation),
        )
        .route(
            route("/api/bot/commands", &[Method::GET, Method::POST]),
            get(super::control::commands).merge(post(super::control::command).layer(
                axum::extract::DefaultBodyLimit::max(crate::limits::BOT_TEXT_BODY_BYTES),
            )),
        )
        .route(
            route("/api/bot/commands/receipts/{key}", &[Method::GET]),
            get(super::control::command_receipt),
        )
        .route(
            route("/api/bot/message-context", &[Method::GET]),
            get(super::control::message_context),
        )
        .route(route("/api/bot/schema", &[Method::GET]), get(schema))
        .layer(axum::extract::DefaultBodyLimit::max(
            crate::limits::BOT_BODY_BYTES,
        ))
}

#[cfg(test)]
#[allow(dead_code)]
fn authenticate(app: &App, headers: &HeaderMap) -> Result<Context, Error> {
    Context::authenticate(app, headers)
}

#[allow(dead_code)]
fn status_code(status: StatusCode) -> StatusCode {
    status
}

pub(super) fn admit(engine: &crate::engine::Engine, context: &Context) -> Result<String, Error> {
    let user = context.user(engine)?;
    engine
        .admit_bot_account(&context.account)
        .map_err(|e| Error::new(Code::RateLimited, e))?;
    Ok(user)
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

enum CredentialUpdate {
    Issue(models::CredentialInput),
    Clear,
    Revoke(String),
}

async fn credential_capabilities(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_issuer_async(&app, &headers).await?;
        app.inspect_engine(move |engine, _| engine.bot_issuer_capabilities(&context))
            .await
            .map(Json)
    })
    .await
    .map_err(Error::storage)?
}

async fn credential(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<models::CredentialInput>,
) -> Result<Json<Value>, Error> {
    update_credentials(app, headers, CredentialUpdate::Issue(input)).await
}

async fn clear_credentials(
    State(app): State<App>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, Error> {
    if !body.is_empty() {
        return Err(Error::new(
            Code::InvalidRequest,
            "Clearing worker credentials requires an empty request body.",
        ));
    }
    update_credentials(app, headers, CredentialUpdate::Clear).await
}

async fn revoke_credential(
    State(app): State<App>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, Error> {
    if !body.is_empty() {
        return Err(Error::new(
            Code::InvalidRequest,
            "Revoking a worker credential requires an empty request body.",
        ));
    }
    update_credentials(app, headers, CredentialUpdate::Revoke(id)).await
}

async fn update_credentials(
    app: App,
    headers: HeaderMap,
    update: CredentialUpdate,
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
                    match update {
                        CredentialUpdate::Issue(input) => engine
                            .prepare_bot_credential(&context, input)
                            .map(|(result, pending)| (result, Some(pending))),
                        CredentialUpdate::Clear => engine.prepare_bot_clear(&context),
                        CredentialUpdate::Revoke(id) => engine
                            .prepare_bot_revoke(&context, &id)
                            .map(|pending| (json!({"ok":true}), Some(pending))),
                    }
                }
            })
            .await?;
        let Some(pending) = pending else {
            return Ok(Json(result));
        };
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

async fn schema(State(app): State<App>, headers: HeaderMap) -> Result<Response, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let _context = Context::authenticate_async(&app, &headers).await?;
        Ok((
            [(header::CONTENT_TYPE, "application/json")],
            Bytes::from_static(include_bytes!("../../../docs/bot-v2.schema.json")),
        )
            .into_response())
    })
    .await
    .map_err(Error::storage)?
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
#[path = "tests/mod.rs"]
mod tests;
