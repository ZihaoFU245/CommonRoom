use super::security::{check_origin, check_read_origin};
use super::*;
use axum::{
    extract::{Query, State},
    http::HeaderMap,
};
use serde::Deserialize;
#[derive(Deserialize)]
pub(crate) struct HistoryQuery {
    view: Option<String>,
    conversation_id: Option<String>,
    message_id: Option<String>,
    content_revision: Option<u64>,
    start: Option<u64>,
    end: Option<u64>,
    before: Option<u64>,
    after: Option<u64>,
    around: Option<u64>,
    limit: Option<usize>,
}
pub(crate) async fn history(
    State(app): State<App>,
    headers: HeaderMap,
    Query(input): Query<HistoryQuery>,
) -> Result<Response, ApiError> {
    let context = if super::auth::machine(&headers) {
        if input.view.is_some() == input.conversation_id.is_some() {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "Use exactly one of view or conversation_id.",
            ));
        }
        if input.limit.is_some_and(|limit| limit > 100) {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "History limit is at most 100.",
            ));
        }
        Some(crate::bots::auth::Context::authenticate_async(&app, &headers).await?)
    } else {
        check_read_origin(&app, &headers)?;
        if input.view.is_none() {
            return Err(error(StatusCode::BAD_REQUEST, "A view is required."));
        }
        None
    };
    let mut range = crate::engine::HistoryRange {
        start: input.start,
        end: input.end,
        before: input.before,
        after: input.after,
        around: input.around,
        limit: input.limit,
    };
    range.validate()?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let (user, target, store) = app
            .inspect_engine({
                let context = context.clone();
                let headers = headers.clone();
                let view = input.view;
                let id = input.conversation_id;
                move |engine, config| -> Result<_, ApiError> {
                    let (user, target) = match context {
                        Some(context) => (
                            context.user(engine)?,
                            crate::bots::shared::target(
                                engine,
                                &context,
                                view.as_deref(),
                                id.as_deref(),
                            )?,
                        ),
                        None => {
                            let user = super::auth::identity(engine, config, &headers).ok_or_else(
                                || {
                                    error(
                                        StatusCode::UNAUTHORIZED,
                                        "Invalid or expired credential.",
                                    )
                                },
                            )?;
                            let view = view.ok_or_else(|| {
                                error(StatusCode::BAD_REQUEST, "A view is required.")
                            })?;
                            let (_, id, revision) = engine.conversation(&user, &view)?;
                            (user, crate::bots::shared::Target { id, view, revision })
                        }
                    };
                    Ok((user, target, engine.history_store().clone()))
                }
            })
            .await?;
        if context.is_some() {
            if input
                .content_revision
                .is_some_and(|expected| expected != target.revision)
            {
                return Err(error(
                    StatusCode::CONFLICT,
                    "Content revision changed; rescan history.",
                ));
            }
            if let Some(message_id) = input.message_id.as_deref() {
                if !crate::bots::models::valid_id(message_id) {
                    return Err(error(StatusCode::BAD_REQUEST, "Invalid message ID."));
                }
                if range.start.is_some()
                    || range.end.is_some()
                    || range.before.is_some()
                    || range.after.is_some()
                    || range.around.is_some()
                {
                    return Err(error(
                        StatusCode::BAD_REQUEST,
                        "message_id cannot combine with sequence bounds.",
                    ));
                }
                let (_, message) = store
                    .locate_async(message_id)
                    .await
                    .map_err(crate::engine::EngineError::unavailable)?
                    .filter(|(id, _)| id == &target.id)
                    .ok_or_else(|| {
                        error(
                            StatusCode::NOT_FOUND,
                            "Message is not retained in this conversation.",
                        )
                    })?;
                range.around = Some(message.sequence);
            }
        }
        let page = store
            .page_checked_async(&target.id, target.revision, range, &target.view)
            .await;
        if context.is_some() {
            store.ensure_available_async().await?;
        }
        let mut page = page.map_err(crate::engine::EngineError::from)?;
        let machine = context.is_some();
        let (page, headers, id) = app
            .inspect_engine(move |engine, config| -> Result<_, ApiError> {
                let (current, id, revision) = if let Some(context) = context {
                    let live =
                        crate::bots::shared::target(engine, &context, None, Some(&target.id))?;
                    (context.user(engine)?, live.id, live.revision)
                } else {
                    let current =
                        super::auth::identity(engine, config, &headers).ok_or_else(|| {
                            error(StatusCode::UNAUTHORIZED, "Invalid or expired credential.")
                        })?;
                    let (_, id, revision) = engine.conversation(&current, &target.view)?;
                    (current, id, revision)
                };
                if current != user || id != target.id || revision != target.revision {
                    return Err(error(
                        StatusCode::CONFLICT,
                        "History changed; retry the current page.",
                    ));
                }
                engine.project_history_names(
                    &id,
                    &mut page,
                    !machine && super::colors::enabled(&headers),
                );
                Ok((page, headers, id))
            })
            .await?;
        if machine {
            #[derive(serde::Serialize)]
            struct BotHistory {
                conversation_id: String,
                content_revision: u64,
                #[serde(flatten)]
                page: crate::engine::History,
            }
            return Ok(axum::Json(BotHistory {
                conversation_id: id,
                content_revision: page.revision,
                page,
            })
            .into_response());
        }
        super::revalidation::json(&headers, &page, true)
    })
    .await?
}

#[derive(Deserialize)]
pub(crate) struct Read {
    view: Option<String>,
    conversation_id: Option<String>,
    through: u64,
    #[serde(default)]
    acknowledge_shared_unread: bool,
}
pub(crate) async fn read(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<Read>,
) -> Result<Response, ApiError> {
    if super::auth::machine(&headers) {
        return Ok(crate::bots::shared::read(
            app,
            headers,
            crate::bots::shared::Read {
                conversation_id: input.conversation_id,
                view: input.view,
                through: input.through,
                acknowledge_shared_unread: input.acknowledge_shared_unread,
            },
        )
        .await
        .into_response());
    }
    check_origin(&app, &headers)?;
    let view = input
        .view
        .ok_or_else(|| error(StatusCode::BAD_REQUEST, "A view is required."))?;
    let permit = app.io_permit()?;
    super::admission::spawn_io(permit, async move {
        let id = app
            .inspect_engine({
                let headers = headers.clone();
                let view = view.clone();
                move |engine, config| -> Result<_, ApiError> {
                    let user =
                        super::auth::identity(engine, config, &headers).ok_or_else(|| {
                            error(StatusCode::UNAUTHORIZED, "Invalid or expired credential.")
                        })?;
                    engine
                        .conversation(&user, &view)
                        .map(|(_, id, _)| id)
                        .map_err(ApiError::from)
                }
            })
            .await?;
        let ordering = app.mutations.conversation(id.clone()).await?;
        let config = app.config.clone();
        let cursor = app
            .with_conversation(&ordering, move |engine| -> Result<_, ApiError> {
                let user = super::auth::identity(engine, &config, &headers).ok_or_else(|| {
                    error(StatusCode::UNAUTHORIZED, "Invalid or expired credential.")
                })?;
                if engine.conversation(&user, &view)?.1 != id {
                    return Err(error(
                        StatusCode::CONFLICT,
                        "Conversation changed; retry acknowledgement.",
                    ));
                }
                engine
                    .prepare_read(&user, &view, input.through)
                    .map_err(ApiError::from)
            })
            .await?;
        if !cursor.retained().await? {
            return Err(error(
                StatusCode::BAD_REQUEST,
                "Message is no longer in this conversation.",
            ));
        }
        let committed = cursor.save().await?;
        let changes = app.changes.clone();
        app.with_conversation(&ordering, move |engine| -> Result<_, ApiError> {
            if let Some(user) = engine.publish_read(committed)? {
                let _ = changes.send(Change::Read(user));
            }
            Ok(Json(json!({"ok":true})).into_response())
        })
        .await
    })
    .await?
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn history_query_parses_numeric_bounds_without_flattening() {
        let uri = "/api/history?view=room&start=1000&end=1099&limit=50"
            .parse()
            .unwrap();
        let Query(query) = Query::<HistoryQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.view.as_deref(), Some("room"));
        assert_eq!(query.start, Some(1000));
        assert_eq!(query.end, Some(1099));
        assert_eq!(query.limit, Some(50));
        for (key, value) in [("before", 1000), ("after", 1099), ("around", 1000)] {
            let uri = format!("/api/history?view=%40direct%3Abob&{key}={value}")
                .parse()
                .unwrap();
            let Query(query) = Query::<HistoryQuery>::try_from_uri(&uri).unwrap();
            assert_eq!(query.view.as_deref(), Some("@direct:bob"));
            assert_eq!(query.before.or(query.after).or(query.around), Some(value));
        }
        for query in [
            "start=abc",
            "after=-1",
            "limit=1.5",
            "before=18446744073709551616",
        ] {
            let uri = format!("/api/history?view=room&{query}").parse().unwrap();
            assert!(Query::<HistoryQuery>::try_from_uri(&uri).is_err());
        }
    }
}
