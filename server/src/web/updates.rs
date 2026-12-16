//! Capture a bounded notification batch once; load and serialize off-lock.
use super::{App, Change, auth};
use crate::engine::{
    EngineError,
    authorization::Action,
    avatars::AvatarPlan,
    snapshot::{ConversationPlan, UnreadPlan},
};
use axum::{extract::ws::Utf8Bytes, http::HeaderMap};
use std::collections::BTreeSet;

/// Global invalidations must not disclose private asset IDs.
fn media_frame(changes: &[Change], account: &str, bot: bool) -> Option<String> {
    if bot {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut all = false;
    for change in changes {
        match change {
            Change::Media(target, id) => {
                if target.as_deref().is_some_and(|target| target != account) {
                    continue;
                }
                match (target, id) {
                    (Some(_), Some(id)) => {
                        ids.insert(id.clone());
                    }
                    _ => all = true,
                }
            }
            Change::Metadata(notice) if notice.has_media() => all = true,
            _ => {}
        }
    }
    if !all && ids.is_empty() {
        return None;
    }
    let mut frame = serde_json::json!({ "kind": "media" });
    if !all {
        frame["ids"] = serde_json::json!(ids);
    }
    Some(frame.to_string())
}

enum Plan {
    Ready(Utf8Bytes),
    Avatar(AvatarPlan),
    Conversation(ConversationPlan),
    Read(UnreadPlan),
    Baseline(Option<bool>),
}
impl Plan {
    async fn finish(
        self,
        app: &App,
        headers: &HeaderMap,
        bot: bool,
    ) -> Result<Option<Utf8Bytes>, EngineError> {
        match self {
            Self::Ready(frame) => Ok(Some(frame)),
            Self::Baseline(has_commands) => super::snapshots::value_async(app, headers, bot)
                .await
                .map(|frame| {
                    Some(match has_commands {
                        Some(has_commands) => {
                            super::snapshots::with_bot_commands(frame, has_commands)
                        }
                        None => frame,
                    })
                }),
            Self::Avatar(plan) => match plan.finish_async().await? {
                Some(frame) => encode(frame).await.map(Some),
                None => Ok(None),
            },
            Self::Conversation(plan) => encode(plan.finish_async().await?).await.map(Some),
            Self::Read(plan) => encode(serde_json::json!({
                "kind":"read",
                "unread":plan.finish_async().await?,
            }))
            .await
            .map(Some),
        }
    }
}

async fn encode(frame: impl serde::Serialize + Send + 'static) -> Result<Utf8Bytes, EngineError> {
    Ok(
        tokio::task::spawn_blocking(move || serde_json::to_string(&frame))
            .await
            .map_err(EngineError::unavailable)??
            .into(),
    )
}
#[cfg(test)]
pub(crate) fn browser(
    app: &App,
    headers: &HeaderMap,
    bot: bool,
    changes: &[Change],
) -> Result<(String, Vec<Utf8Bytes>), EngineError> {
    browser_with_interests(
        app,
        headers,
        bot,
        changes,
        &mut super::transport::Interests::default(),
    )
}
#[cfg(test)]
pub(crate) fn browser_with_interests(
    app: &App,
    headers: &HeaderMap,
    bot: bool,
    changes: &[Change],
    interests: &mut super::transport::Interests,
) -> Result<(String, Vec<Utf8Bytes>), EngineError> {
    crate::engine::database_test::block_on_storage(browser_with_interests_async(
        app, headers, bot, changes, interests,
    ))?
}
pub(crate) async fn browser_with_interests_async(
    app: &App,
    headers: &HeaderMap,
    bot: bool,
    changes: &[Change],
    interests: &mut super::transport::Interests,
) -> Result<(String, Vec<Utf8Bytes>), EngineError> {
    let changes: std::sync::Arc<[Change]> = changes.into();
    for _ in 0..3 {
        if app.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(EngineError::Unavailable("Server stopping.".into()));
        }
        let (user, stamp, epoch, ids, presence, plans, refreshed, history) = app
            .inspect_engine({
                let state = app.clone();
                let headers = headers.clone();
                let changes = changes.clone();
                let interests = interests.clone();
                move |engine, config| -> Result<_, EngineError> {
                    let user = auth::identity(engine, config, &headers)
                        .ok_or_else(|| EngineError::Forbidden("Credential revoked.".into()))?;
                    let account = engine
                        .active_account_id(&user)
                        .ok_or("Account unavailable.")?;
                    let baseline = changes.iter().any(|change| {
                        matches!(change, Change::All)
                            || matches!(change, Change::Metadata(notice) if notice.targets(account))
                            || matches!(change, Change::Account(name) if name == &user)
                            || (bot && matches!(change, Change::Read(name) if name == &user))
                    });
                    let presence = !bot && changes.contains(&Change::Presence);
                    let mut ids = BTreeSet::new();
                    let mut plans = Vec::new();
                    let media = media_frame(&changes, account, bot);
                    if let Some(frame) = media {
                        plans.push(Plan::Ready(frame.into()));
                    }
                    let mut catalogue = None;
                    let mut catalogue_position = 0;
                    let refreshed = interests
                        .refresh_needed(baseline)
                        .then(|| {
                            engine.snapshot_stamp(&user, None).map(|stamp| {
                                stamp
                                    .history
                                    .iter()
                                    .map(|(id, _)| id.clone())
                                    .collect::<BTreeSet<_>>()
                            })
                        })
                        .transpose()?;
                    if baseline {
                        ids.extend(refreshed.iter().flatten().cloned());
                        let has_commands = (!bot)
                            .then(|| state.bot_runtimes.commands.has_visible(engine, &user))
                            .transpose()?;
                        plans.push(Plan::Baseline(has_commands));
                    }
                    for change in changes.iter() {
                        let missing_catalogue = catalogue.is_none();
                        match change {
                            Change::Presence if !bot => plans
                                .push(Plan::Ready(engine.presence_frame(&user).to_string().into())),
                            Change::BotCommands(id) if !bot => {
                                if catalogue.is_none()
                                    && engine.bot_target(&user, id, Action::Read).is_ok()
                                {
                                    catalogue = Some(id.clone());
                                }
                            }
                            Change::BotCatalogues(changed) if !bot => {
                                if catalogue.is_none() {
                                    catalogue = changed
                                        .iter()
                                        .find(|id| {
                                            engine.bot_target(&user, id, Action::Read).is_ok()
                                        })
                                        .cloned();
                                }
                            }
                            Change::Metadata(notice) if !bot => {
                                if catalogue.is_none() {
                                    catalogue = notice
                                        .catalogues()
                                        .find(|id| {
                                            engine.bot_target(&user, id, Action::Read).is_ok()
                                        })
                                        .cloned();
                                }
                            }
                            _ if baseline => {}
                            Change::Avatar(owner) if !bot => {
                                if let Some(plan) = engine.avatar_plan(&user, owner) {
                                    ids.extend(plan.history_ids().map(str::to_owned));
                                    plans.push(Plan::Avatar(plan));
                                }
                            }
                            Change::Read(name) if name == &user => {
                                let plan = engine.unread_plan(&user)?;
                                ids.extend(plan.ids().map(str::to_owned));
                                plans.push(Plan::Read(plan));
                            }
                            Change::Conversation(id) if bot => {
                                if engine.bot_target(&user, id, Action::Read).is_ok() {
                                    ids.insert(id.clone());
                                    plans.push(Plan::Ready(
                                serde_json::json!({"kind":"conversation","conversation_id":id})
                                    .to_string()
                                    .into(),
                            ));
                                }
                            }
                            Change::Conversation(id) => {
                                if let Some(plan) = engine.conversation_plan_for(
                                    &user,
                                    id,
                                    super::colors::enabled(&headers),
                                )? {
                                    ids.insert(plan.id().into());
                                    plans.push(Plan::Conversation(plan));
                                }
                            }
                            _ => {}
                        }
                        if missing_catalogue && catalogue.is_some() {
                            catalogue_position = plans.len();
                        }
                    }
                    // Every browser fetches the complete paginated directory. One
                    // authorized invalidation represents this whole catalogue batch.
                    if let Some(id) = catalogue {
                        let empty = !state.bot_runtimes.commands.has_visible(engine, &user)?;
                        ids.insert(id.clone());
                        let frame = if empty {
                            serde_json::json!({"kind":"bot_commands","conversation_id":id,"empty":true})
                        } else {
                            serde_json::json!({"kind":"bot_commands","conversation_id":id})
                        };
                        plans.insert(catalogue_position, Plan::Ready(frame.to_string().into()));
                    }
                    let stamp = engine.delivery_stamp(&user, &ids, presence)?;
                    let epoch = engine.view_epoch(account);
                    Ok((
                        user,
                        stamp,
                        epoch,
                        ids,
                        presence,
                        plans,
                        refreshed,
                        engine.history_store().clone(),
                    ))
                }
            })
            .await?;
        // Always revalidate even if a read failed: a deletion/revocation may
        // explain that failure, and retry must capture the new authority.
        let mut frames = Vec::new();
        let mut result = Ok(());
        for plan in plans {
            match plan.finish(app, headers, bot).await {
                Ok(frame) => frames.extend(frame),
                Err(error) => {
                    result = Err(error);
                    break;
                }
            }
        }
        history.ensure_available_async().await?;
        let validated = app
            .inspect_engine({
                let headers = headers.clone();
                let user = user.clone();
                let mut interests = interests.clone();
                move |engine, config| -> Result<_, EngineError> {
                    if auth::identity(engine, config, &headers).as_deref() != Some(&user) {
                        return Err(EngineError::Forbidden("Credential revoked.".into()));
                    }
                    let account = engine
                        .active_account_id(&user)
                        .ok_or("Account unavailable.")?;
                    if engine.view_epoch(account) != epoch
                        && engine.delivery_stamp(&user, &ids, presence).as_ref().ok()
                            != Some(&stamp)
                    {
                        return Ok(None);
                    }
                    interests.bind(account);
                    if let Some(ids) = refreshed {
                        interests.refresh(ids, engine.metadata_clock());
                    }
                    Ok(Some(interests))
                }
            })
            .await?;
        if let Some(validated) = validated {
            *interests = validated;
            result?;
            return Ok((user, frames));
        }
    }
    Err(EngineError::Conflict(
        "Notifications changed; retry shortly.".into(),
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests;
