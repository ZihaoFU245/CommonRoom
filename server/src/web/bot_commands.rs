use super::*;
use axum::{
    extract::{Query, State},
    http::HeaderMap,
};
use serde::Deserialize;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct QueryInput {
    conversation_id: Option<String>,
    after: Option<String>,
}
const DIRECTORY_PAGE_CONVERSATIONS: usize = 32;
const DIRECTORY_PAGE_BYTES: usize = 512 * 1024;
pub(crate) async fn get(
    State(app): State<App>,
    headers: HeaderMap,
    Query(input): Query<QueryInput>,
) -> Result<Response, ApiError> {
    let access = media::request_access(&app, &headers, "read", true).await?;
    let value = get_as(State(app), access, Query(input)).await?;
    revalidation::json(&headers, &value.0, false)
}

pub(crate) async fn get_as(
    State(app): State<App>,
    access: media::Access,
    Query(input): Query<QueryInput>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if input
        .after
        .as_ref()
        .is_some_and(|id| !crate::bots::models::valid_id(id))
        || (input.after.is_some() && input.conversation_id.is_some())
    {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Invalid command directory cursor.",
        ));
    }
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let (identity, store) = media::native_context(&app, access).await?;
        store.health().await?;
        let state = app.clone();
        let value = app
            .inspect_engine(move |engine, _| {
                media::verify_identity(&identity, engine)?;
                let directory = |id: &str| -> Result<_, ApiError> {
                    identity.permit_conversation(engine, id)?;
                    Ok(state
                        .bot_runtimes
                        .commands
                        .visible(engine, &identity.user, id)
                        .map(|bots| json!({"conversation_id":id,"bots":bots}))?)
                };
                if let Some(id) = input.conversation_id {
                    return directory(&id);
                }
                let mut conversations: Vec<serde_json::Value> = Vec::new();
                let ids = state.bot_runtimes.commands.active_conversations()?;
                let mut bytes = 0;
                let mut next = None;
                for id in ids
                    .into_iter()
                    .filter(|id| input.after.as_ref().is_none_or(|after| id > after))
                {
                    match identity.permit_conversation(engine, &id) {
                        Ok(()) => {}
                        Err(cause)
                            if matches!(
                                cause.status,
                                StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
                            ) =>
                        {
                            continue;
                        }
                        Err(cause) => return Err(cause),
                    }
                    let bots =
                        match state
                            .bot_runtimes
                            .commands
                            .visible(engine, &identity.user, &id)
                        {
                            Ok(bots) => bots,
                            Err(
                                crate::engine::EngineError::Forbidden(_)
                                | crate::engine::EngineError::NotFound(_),
                            ) => {
                                continue;
                            }
                            Err(cause) => return Err(cause.into()),
                        };
                    if bots.is_empty() {
                        continue;
                    }
                    let value = json!({"conversation_id":id,"bots":bots});
                    let size = serde_json::to_vec(&value)
                        .map_err(|_| {
                            error(
                                StatusCode::SERVICE_UNAVAILABLE,
                                "Command metadata unavailable.",
                            )
                        })?
                        .len();
                    // Include at least one large conversation to guarantee forward progress.
                    if !conversations.is_empty()
                        && (conversations.len() >= DIRECTORY_PAGE_CONVERSATIONS
                            || bytes + size > DIRECTORY_PAGE_BYTES)
                    {
                        next = conversations
                            .last()
                            .and_then(|entry| entry["conversation_id"].as_str())
                            .map(str::to_owned);
                        break;
                    }
                    bytes += size;
                    conversations.push(value);
                }
                Ok(json!({"conversations":conversations,"next":next}))
            })
            .await?;
        Ok(Json(value))
    })
    .await?
}
