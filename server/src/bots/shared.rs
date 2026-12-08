//! v2 machine adapters on shared browser paths. Shared reads and writes use the
//! browser handlers/engine plans; this module only layers worker authentication,
//! credential scopes and keyed retry receipts around them.
use super::{
    auth::Context,
    error::{Code, Error},
    models,
};
use crate::{engine::authorization::Action, web::App};
use axum::{
    Json,
    body::Bytes,
    extract::State,
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) async fn me(app: App, headers: HeaderMap) -> Result<Response, Error> {
    let context = Context::authenticate_async(&app, &headers).await?;
    let permit = app.io_permit()?;
    let value = tokio::spawn(async move {
        let _permit = permit;
        crate::web::snapshots::bot_value_async(&app, &context).await
    })
    .await
    .map_err(Error::storage)??;
    Ok((
        [(header::CONTENT_TYPE, "application/json")],
        Bytes::from(value),
    )
        .into_response())
}

pub(crate) struct Target {
    pub(crate) id: String,
    pub(crate) view: String,
    pub(crate) revision: u64,
}

pub(crate) fn target(
    engine: &crate::engine::Engine,
    context: &Context,
    view: Option<&str>,
    id: Option<&str>,
) -> Result<Target, Error> {
    let user = context.user(engine)?;
    let (id, revision, target) = match (view, id) {
        (Some(_), Some(_)) => {
            return Err(Error::new(
                Code::InvalidRequest,
                "Use either view or conversation_id.",
            ));
        }
        (None, None) => {
            return Err(Error::new(
                Code::InvalidRequest,
                "A view or conversation_id is required.",
            ));
        }
        (Some(view), None) => {
            let (_, id, revision) = engine.conversation(&user, view)?;
            let target = engine.bot_target(&user, &id, Action::Read)?;
            (id, revision, target)
        }
        (None, Some(id)) => {
            let target = engine.bot_target(&user, id, Action::Read)?;
            (id.to_owned(), target.revision, target)
        }
    };
    if context
        .permits(engine, "read", super::auth::Scope::Conversation(&id))
        .is_err()
    {
        return Err(Error::new(Code::Forbidden, "Credential scope denied."));
    }
    let view = view.map_or(target.view, str::to_owned);
    Ok(Target { id, view, revision })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Read {
    pub(crate) conversation_id: Option<String>,
    pub(crate) view: Option<String>,
    pub(crate) through: u64,
    #[serde(default)]
    pub(crate) acknowledge_shared_unread: bool,
}

pub(crate) async fn read(app: App, headers: HeaderMap, input: Read) -> Result<Json<Value>, Error> {
    if !input.acknowledge_shared_unread {
        return Err(Error::new(
            Code::InvalidRequest,
            "Explicit shared unread acknowledgement required.",
        ));
    }
    if input.view.is_some() == input.conversation_id.is_some() {
        return Err(Error::new(
            Code::InvalidRequest,
            "Use exactly one of view or conversation_id.",
        ));
    }
    let context = Context::authenticate_async(&app, &headers).await?;
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let target = app
            .inspect_engine({
                let context = context.clone();
                let view = input.view.clone();
                let id = input.conversation_id.clone();
                move |engine, _| target(engine, &context, view.as_deref(), id.as_deref())
            })
            .await?;
        let ordering = app.mutations.conversation(target.id.clone()).await?;
        let cursor = app
            .with_conversation(&ordering, {
                let context = context.clone();
                let id = target.id.clone();
                let through = input.through;
                move |engine| -> Result<_, Error> {
                    let user = super::api::admit(engine, &context)?;
                    context.permits(engine, "read", super::auth::Scope::Conversation(&id))?;
                    context.permits(engine, "read_ack", super::auth::Scope::Conversation(&id))?;
                    let current = engine.bot_target(&user, &id, Action::Read)?;
                    Ok(engine.prepare_read(&user, &current.view, through)?)
                }
            })
            .await?;
        if !cursor.unchanged && !cursor.retained().await? {
            return Err(Error::new(
                Code::MessageGone,
                "Read position is no longer retained.",
            ));
        }
        let committed = cursor.save().await?;
        let changes = app.changes.clone();
        app.with_conversation(&ordering, move |engine| -> Result<_, Error> {
            if let Some(user) = engine.publish_read(committed)? {
                let _ = changes.send(crate::web::Change::Read(user));
            }
            context.user(engine)?;
            Ok(Json(json!({"ok":true})))
        })
        .await
    })
    .await
    .map_err(Error::storage)?
}

pub(crate) async fn message(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<models::MessageInput>,
) -> Result<Json<Value>, Error> {
    if !crate::web::auth::machine(&headers) {
        return Err(Error::new(Code::Unauthorized, "Bot credential required."));
    }
    let key = super::api::idempotency_key(&headers)?;
    super::mutations::message(app, headers, input, key)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ReactionInput {
    conversation_id: String,
    message_id: String,
    reaction: String,
    active: bool,
}

pub(crate) async fn reaction(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<ReactionInput>,
) -> Result<Json<Value>, Error> {
    if !crate::web::auth::machine(&headers) {
        return Err(Error::new(Code::Unauthorized, "Bot credential required."));
    }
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
