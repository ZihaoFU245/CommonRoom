//! v2 worker socket: the shared browser delta/resume transport with credential
//! scopes applied to each baseline and conversation projection.
use super::{
    auth::Context,
    error::{Code, Error},
};
use crate::{
    engine::authorization::Action,
    web::{App, Change, socket::send},
};
use axum::extract::ws::Utf8Bytes;
use axum::{
    extract::{
        WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::HeaderMap,
    response::Response,
};
use serde::Deserialize;
use serde_json::json;
use std::time::Instant;

pub(crate) async fn upgrade(
    app: App,
    headers: HeaderMap,
    resume: Option<String>,
    delta: bool,
    ws: WebSocketUpgrade,
) -> Result<Response, Error> {
    let context = Context::authenticate_async(&app, &headers).await?;
    app.inspect_engine({
        let context = context.clone();
        move |engine, _| context.permits(engine, "read", super::auth::Scope::Global)
    })
    .await?;
    let lease = app
        .admission
        .socket(context.account.clone(), crate::web::admission::Profile::Bot)
        .map_err(Error::storage)?;
    Ok(ws
        .max_message_size(crate::web::transport::MAX_FRAME_BYTES)
        .max_frame_size(crate::web::transport::MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            crate::web::transport::run(
                &app,
                lease,
                connection(app.clone(), context, socket, resume, delta),
            )
            .await;
        }))
}

#[cfg(test)]
pub(crate) fn render_changes(
    app: &App,
    context: &Context,
    changes: &[Change],
) -> Result<(String, Vec<Utf8Bytes>), Error> {
    crate::engine::database_test::block_on_storage(render_changes_async(app, context, changes))
        .map_err(Error::storage)?
}

#[cfg(test)]
async fn render_changes_async(
    app: &App,
    context: &Context,
    changes: &[Change],
) -> Result<(String, Vec<Utf8Bytes>), Error> {
    let user = app
        .inspect_engine({
            let context = context.clone();
            move |engine, _| context.user(engine)
        })
        .await?;
    let mut frames = Vec::new();
    let baseline = changes.iter().any(|change| {
        matches!(change, Change::All)
            || matches!(change, Change::Metadata(notice) if notice.targets(&context.account))
    });
    if baseline {
        frames.push(snapshot(app, context, None).await?);
    }
    for change in changes {
        match change {
            Change::Conversation(id) => {
                let allowed = app
                    .inspect_engine({
                        let context = context.clone();
                        let id = id.clone();
                        move |engine, _| {
                            context.permits(
                                engine,
                                "read",
                                crate::bots::auth::Scope::Conversation(&id),
                            )
                        }
                    })
                    .await;
                match allowed {
                    Ok(()) => {
                        if let Some(frame) = conversation_frame(app, context, id).await? {
                            frames.push(frame);
                        }
                    }
                    Err(error) if error.code == Code::Forbidden => {}
                    Err(error) => return Err(error),
                }
            }
            Change::Presence => {
                if let Some(frame) = presence_frame(app, context).await? {
                    frames.push(frame);
                }
            }
            _ => {}
        }
    }
    Ok((user, frames))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Activity {
    kind: String,
    conversation_id: String,
    state: String,
    draft: Option<String>,
    run_id: Option<String>,
}

struct Presence {
    app: App,
    user: String,
}
impl Drop for Presence {
    fn drop(&mut self) {
        let app = self.app.clone();
        let user = self.user.clone();
        let _job = tokio::task::spawn_blocking(move || app.update_presence(Some(&user), None));
    }
}

async fn snapshot(
    app: &App,
    context: &Context,
    tails: Option<&mut crate::web::deltas::Tails>,
) -> Result<Utf8Bytes, Error> {
    let frame = crate::web::snapshots::bot_value_async(app, context).await?;
    Ok(match tails {
        Some(tails) => tails.encode(frame),
        None => frame,
    })
}

async fn conversation_frame(
    app: &App,
    context: &Context,
    id: &str,
) -> Result<Option<Utf8Bytes>, Error> {
    let id = id.to_owned();
    let plan = app
        .inspect_engine({
            let context = context.clone();
            let id = id.clone();
            move |engine, _| -> Result<_, Error> {
                let user = context.user(engine)?;
                context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&id))?;
                if engine.bot_target(&user, &id, Action::Read).is_err() {
                    return Ok(None);
                }
                Ok(engine.conversation_plan_for(&user, &id, false)?)
            }
        })
        .await?;
    let Some(plan) = plan else {
        return Ok(None);
    };
    let frame = plan.finish_async().await?;
    let bytes: Utf8Bytes = serde_json::to_string(&frame)?.into();
    app.inspect_engine({
        let context = context.clone();
        move |engine, _| -> Result<(), Error> {
            let user = context.user(engine)?;
            context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&id))?;
            engine.bot_target(&user, &id, Action::Read)?;
            Ok(())
        }
    })
    .await?;
    Ok(Some(bytes))
}

async fn baseline_needed(app: &App, context: &Context, changes: &[Change]) -> Result<bool, Error> {
    let context = context.clone();
    let changes = changes.to_vec();
    app.inspect_engine(move |engine, _| -> Result<bool, Error> {
        let user = context.user(engine)?;
        Ok(changes.iter().any(|change| match change {
            Change::All => true,
            Change::Metadata(notice) => notice.targets(&context.account),
            Change::Account(name) | Change::Read(name) => name == &user,
            _ => false,
        }))
    })
    .await
}

async fn presence_frame(app: &App, context: &Context) -> Result<Option<Utf8Bytes>, Error> {
    app.inspect_engine({
        let context = context.clone();
        move |engine, _| -> Result<_, Error> {
            let user = context.user(engine)?;
            if context.metadata(engine)?.conversations.is_some() {
                return Ok(None);
            }
            Ok(Some(engine.presence_frame(&user).to_string().into()))
        }
    })
    .await
}

async fn refresh_interests(
    app: &App,
    context: &Context,
    interests: &mut crate::web::transport::Interests,
) -> Result<(), Error> {
    let (ids, clock) = app
        .inspect_engine({
            let context = context.clone();
            move |engine, _| {
                let ids = context.readable_conversations(engine)?;
                Ok::<_, Error>((ids, engine.metadata_clock()))
            }
        })
        .await?;
    interests.refresh(ids, clock);
    Ok(())
}

async fn allowed_activity(app: &App, context: &Context, id: &str) -> Result<bool, Error> {
    app.inspect_engine({
        let context = context.clone();
        let id = id.to_owned();
        move |engine, _| -> Result<bool, Error> {
            let user = context.user(engine)?;
            context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&id))?;
            Ok(engine.bot_target(&user, &id, Action::Read).is_ok())
        }
    })
    .await
}

async fn connection(
    app: App,
    context: Context,
    mut socket: WebSocket,
    resume: Option<String>,
    delta: bool,
) {
    let Ok(user) = context.verify_async(&app).await else {
        return;
    };
    let initial = tokio::task::spawn_blocking({
        let app = app.clone();
        let user = user.clone();
        move || app.update_presence(None, Some(&user))
    })
    .await;
    if !matches!(initial, Ok(Ok(()))) {
        return;
    }
    let mut presence = Presence {
        app: app.clone(),
        user,
    };
    let mut events = crate::web::transport::Events::new(&app, true);
    let mut interests = crate::web::transport::Interests::default();
    let mut tails = delta.then(crate::web::deltas::Tails::default);
    let mut resumed = false;
    if let Some(token) = resume
        && let Ok(Some(frames)) =
            crate::web::snapshots::resume_bot(&app, &context, token, &mut interests, tails.as_mut())
                .await
    {
        for frame in frames {
            if !send(&mut socket, Message::Text(frame)).await {
                return;
            }
        }
        resumed = true;
    }
    if !resumed {
        interests = Default::default();
        tails = delta.then(crate::web::deltas::Tails::default);
        match snapshot(&app, &context, tails.as_mut()).await {
            Ok(frame) => {
                if !send(&mut socket, Message::Text(frame)).await {
                    return;
                }
            }
            Err(error) => {
                let _ = send(
                    &mut socket,
                    Message::Text(
                        json!({"kind":"error","id":null,"error":error})
                            .to_string()
                            .into(),
                    ),
                )
                .await;
                return;
            }
        }
        let _ = refresh_interests(&app, &context, &mut interests).await;
    }

    let (worker, mut interrupts) = app.bot_runtimes.interrupts.worker(context.account.clone());
    let worker = std::sync::Arc::new(worker);
    let mut budget = crate::web::transport::Budget::new();
    let mut commands = super::discovery::Runtime::default();
    loop {
        while let Some(frame) = commands.next() {
            if !send(&mut socket, Message::Text(frame.to_string().into())).await {
                return;
            }
        }
        let event = tokio::select! {
            event = events.next(&mut socket) => event,
            Some(signal) = interrupts.recv() => {
                let allowed = app.inspect_engine({
                    let context = context.clone();
                    let id = signal.conversation_id.clone();
                    move |engine, _| -> Result<(), Error> {
                        let user = context.user(engine)?;
                        context.permits(engine, "activity", super::auth::Scope::Conversation(&id))?;
                        engine.bot_target(&user, &id, Action::Send)?;
                        Ok(())
                    }
                }).await;
                if allowed.is_ok() && worker.current(&signal)
                    && !send(&mut socket, Message::Text(json!(signal).to_string().into())).await
                {
                    break;
                }
                continue;
            }
        };
        match event {
            crate::web::transport::Event::Maintenance => {
                // Revocation and expiry invalidate in-memory metadata; close
                // promptly even when no unrelated broadcast arrives.
                if app
                    .inspect_engine({
                        let context = context.clone();
                        move |engine, _| context.user(engine)
                    })
                    .await
                    .is_err()
                {
                    break;
                }
            }
            crate::web::transport::Event::Heartbeat(alive) => {
                if !alive {
                    break;
                }
                let Ok(user) = context.verify_async(&app).await else {
                    break;
                };
                if user != presence.user {
                    let state = app.clone();
                    let old = presence.user.clone();
                    let current = user.clone();
                    if !matches!(
                        tokio::task::spawn_blocking(
                            move || state.update_presence(Some(&old), Some(&current))
                        )
                        .await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                presence.user = user;
                if !send(&mut socket, Message::Ping(Vec::new().into())).await {
                    break;
                }
            }
            crate::web::transport::Event::Change(change) => {
                let change = match change {
                    Ok(change) => change,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => Change::All,
                    Err(_) => break,
                };
                let mut changes = events.take_batch(change);
                if changes.contains(&Change::Shutdown) {
                    break;
                }
                if commands.active()
                    && changes.iter().any(|change| {
                        matches!(
                            change,
                            Change::All | Change::Metadata(_) | Change::BotCatalogues(_)
                        )
                    })
                    && commands.apply(&app, &context, None).await.is_err()
                {
                    break;
                }
                changes.retain(|change| {
                    !interests.excludes(change)
                        && !matches!(
                            change,
                            Change::Avatar(_)
                                | Change::Media(_, _)
                                | Change::BotCatalogues(_)
                                | Change::BotCommands(_)
                        )
                        && !matches!(change, Change::Metadata(notice) if !notice.targets(&context.account))
                });
                if changes.is_empty() {
                    continue;
                }
                let baseline = match baseline_needed(&app, &context, &changes).await {
                    Ok(baseline) => baseline,
                    Err(error) if matches!(error.code, Code::Unauthorized | Code::Forbidden) => {
                        break;
                    }
                    Err(error) => {
                        tracing::warn!(%error, "Bot socket baseline check deferred");
                        continue;
                    }
                };
                if baseline {
                    match snapshot(&app, &context, tails.as_mut()).await {
                        Ok(frame) => {
                            if refresh_interests(&app, &context, &mut interests)
                                .await
                                .is_err()
                            {
                                break;
                            }
                            if !send(&mut socket, Message::Text(frame)).await {
                                break;
                            }
                        }
                        Err(error) => {
                            let _ = send(
                                &mut socket,
                                Message::Text(
                                    json!({"kind":"error","id":null,"error":error})
                                        .to_string()
                                        .into(),
                                ),
                            )
                            .await;
                            break;
                        }
                    }
                    continue;
                }
                let mut failed = false;
                for change in changes {
                    let frame = match change {
                        Change::Conversation(id) => conversation_frame(&app, &context, &id).await,
                        Change::Presence => presence_frame(&app, &context).await,
                        Change::Read(_) => Ok(None),
                        _ => Ok(None),
                    };
                    match frame {
                        Ok(Some(frame)) => {
                            let frame = match &mut tails {
                                Some(tails) => tails.encode(frame),
                                None => frame,
                            };
                            if !send(&mut socket, Message::Text(frame)).await {
                                failed = true;
                                break;
                            }
                        }
                        Ok(None) => {}
                        Err(error) => {
                            tracing::warn!(%error, "Bot socket update deferred");
                            let _ = send(
                                &mut socket,
                                Message::Text(
                                    json!({"kind":"error","id":null,"error":error})
                                        .to_string()
                                        .into(),
                                ),
                            )
                            .await;
                            failed = true;
                            break;
                        }
                    }
                }
                if failed {
                    break;
                }
            }
            crate::web::transport::Event::Activity(activity) => {
                let Ok(activity) = activity else {
                    continue;
                };
                let id = activity["conversation_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                if interests.excludes(&Change::Conversation(id.clone())) {
                    continue;
                }
                let allowed = allowed_activity(&app, &context, &id).await;
                if matches!(allowed, Ok(true))
                    && !send(&mut socket, Message::Text(activity.to_string().into())).await
                {
                    break;
                }
            }
            crate::web::transport::Event::Incoming(incoming) => {
                let Some(Ok(message)) = incoming else {
                    break;
                };
                match message {
                    Message::Text(raw) => {
                        let discovery =
                            serde_json::from_str::<super::discovery::Control>(&raw).ok();
                        let expected = discovery
                            .as_ref()
                            .is_some_and(|control| commands.expected(control));
                        let admission = if expected {
                            Ok(())
                        } else if !budget.admit(Instant::now()) {
                            Err(Error::new(Code::RateLimited, "Control budget exhausted."))
                        } else {
                            async {
                                context.verify_async(&app).await?;
                                let ordering = app.mutations.metadata().await?;
                                app.with_metadata(&ordering, {
                                    let context = context.clone();
                                    move |engine| -> Result<_, Error> {
                                        context.user(engine)?;
                                        engine.admit_bot_account(&context.account).map_err(
                                            |message| Error::new(Code::RateLimited, message),
                                        )
                                    }
                                })
                                .await
                            }
                            .await
                        };
                        let result = if let Some(control) = discovery {
                            let id = match &control {
                                super::discovery::Control::Response { id, .. } => Some(id.clone()),
                                _ => None,
                            };
                            let result = if let Err(error) = admission {
                                Err(error)
                            } else {
                                commands
                                    .apply(&app, &context, Some(control))
                                    .await
                                    .map(|_| ())
                            };
                            (id, result)
                        } else if let Ok(activity) = serde_json::from_str::<Activity>(&raw) {
                            let result = async {
                                admission?;
                                context.verify_async(&app).await?;
                                app.inspect_engine({
                                    let context = context.clone();
                                    let activity = activity;
                                    let worker = worker.clone();
                                    let sender = app.bot_runtimes.activities.clone();
                                    move |engine, _| -> Result<_, Error> {
                                        if activity.kind != "activity"
                                            || !["working", "idle"]
                                                .contains(&activity.state.as_str())
                                        {
                                            return Err(Error::new(
                                                Code::InvalidRequest,
                                                "Invalid activity.",
                                            ));
                                        }
                                        if activity.draft.as_ref().is_some_and(|text| {
                                            text.len() > 16000
                                                || text.chars().count()
                                                    > crate::limits::MAX_MESSAGE_CHARS
                                        }) {
                                            return Err(Error::new(
                                                Code::InvalidRequest,
                                                "Draft exceeds its limit.",
                                            ));
                                        }
                                        let user = context.user(engine)?;
                                        context.permits(
                                            engine,
                                            "activity",
                                            crate::bots::auth::Scope::Conversation(
                                                &activity.conversation_id,
                                            ),
                                        )?;
                                        engine.bot_target(
                                            &user,
                                            &activity.conversation_id,
                                            Action::Send,
                                        )?;
                                        if activity
                                            .run_id
                                            .as_deref()
                                            .is_some_and(|id| !super::models::valid_id(id))
                                        {
                                            return Err(Error::new(
                                                Code::InvalidRequest,
                                                "Invalid run ID.",
                                            ));
                                        }
                                        let working = activity.state == "working";
                                        let expires = super::now() + 30;
                                        if !worker.activity(
                                            &activity.conversation_id,
                                            activity.run_id.as_deref(),
                                            working,
                                            expires,
                                        )? {
                                            return Ok(());
                                        }
                                        let mut frame = json!({
                                            "kind":"activity",
                                            "conversation_id":activity.conversation_id,
                                            "account_id":context.account,
                                            "username":user,
                                            "state":activity.state,
                                            "expires":expires
                                        });
                                        if let Some(draft) = activity.draft {
                                            frame["draft"] = json!(draft);
                                        }
                                        if let Some(run_id) = activity.run_id {
                                            frame["run_id"] = json!(run_id);
                                        }
                                        let _ = sender.send(frame);
                                        Ok(())
                                    }
                                })
                                .await
                            }
                            .await;
                            (None, result)
                        } else {
                            (
                                None,
                                Err(Error::new(
                                    Code::InvalidRequest,
                                    "Only command discovery and activity frames are accepted; send chat through shared HTTP paths.",
                                )),
                            )
                        };
                        let frame = match result {
                            (id, Ok(())) => json!({"kind":"config_ack","id":id}),
                            (id, Err(error)) => json!({"kind":"error","id":id,"error":error}),
                        };
                        if !send(&mut socket, Message::Text(frame.to_string().into())).await {
                            break;
                        }
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
    let _ = send(&mut socket, Message::Close(None)).await;
}
