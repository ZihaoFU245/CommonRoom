//! Prepare browser chat writes, persist them, then publish the committed result.
use super::commands::{capture, identify_browser, phase};
use super::*;
use crate::engine::{BrowserOperation, EngineError};
use axum::http::HeaderMap;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    pub(super) id: u64,
    room: Option<String>,
    #[serde(default)]
    markdown: bool,
    operation: BrowserOperation,
}

enum PreparedWrite {
    Message(Box<crate::engine::PendingMessage>),
    History(crate::engine::PendingHistory),
}
enum MessagePlan {
    Append(String),
    Action(crate::engine::BrowserActionPlan),
}
#[derive(Clone)]
enum MessageRequest {
    Text(commands::Input),
    Operation(Input),
}
#[derive(Clone, Copy)]
enum MessageContent<'a> {
    Text(&'a str),
    Operation(&'a BrowserOperation),
}

impl MessageRequest {
    fn room(&self) -> Option<&str> {
        match self {
            Self::Text(input) => input.room.as_deref(),
            Self::Operation(input) => input.room.as_deref(),
        }
    }
    fn markdown(&self) -> bool {
        match self {
            Self::Text(input) => input.markdown,
            Self::Operation(input) => input.markdown,
        }
    }
    fn phase<T>(
        &self,
        engine: &mut Engine,
        identity: &auth::Identity,
        operation: impl FnOnce(&mut Engine, MessageContent<'_>) -> Result<T, EngineError>,
    ) -> Result<T, EngineError> {
        match self {
            Self::Text(input) => phase(engine, identity, input, |engine, text| {
                operation(engine, MessageContent::Text(text))
            }),
            Self::Operation(input) => {
                identity.verify(engine)?;
                operation(engine, MessageContent::Operation(&input.operation))
            }
        }
    }
    fn plan(
        &self,
        engine: &Engine,
        user: &str,
        content: MessageContent<'_>,
    ) -> Result<MessagePlan, EngineError> {
        match content {
            MessageContent::Text(text)
                if matches!(
                    text.split_whitespace().next(),
                    Some("/reply" | "/edit" | "/react" | "/retract")
                ) =>
            {
                engine
                    .browser_action_plan(user, self.room(), text)
                    .map(MessagePlan::Action)
            }
            MessageContent::Text(text) => engine
                .browser_message_conversation(user, self.room(), text)
                .map(MessagePlan::Append),
            MessageContent::Operation(BrowserOperation::Send { recipient, .. }) => engine
                .browser_send_conversation(user, self.room(), recipient.as_deref())
                .map(MessagePlan::Append),
            MessageContent::Operation(operation) => engine
                .browser_operation_plan(user, self.room(), operation)
                .map(MessagePlan::Action),
        }
    }

    fn prepare_append(
        &self,
        engine: &Engine,
        user: &str,
        content: MessageContent<'_>,
    ) -> Result<(crate::engine::PendingMessage, String), EngineError> {
        let pending = match content {
            MessageContent::Text(text) => {
                engine.prepare_browser_message(user, self.room(), text, self.markdown())?
            }
            MessageContent::Operation(BrowserOperation::Send {
                text,
                recipient: Some(recipient),
            }) => engine.prepare_browser_direct(user, recipient, text, self.markdown(), false)?,
            MessageContent::Operation(BrowserOperation::Send {
                text,
                recipient: None,
            }) => engine.prepare_browser_text(user, self.room(), text, self.markdown())?,
            MessageContent::Operation(_) => return Err("Invalid message operation.".into()),
        };
        let reply = if matches!(content, MessageContent::Text(text) if text.split_whitespace().next() == Some("/tell"))
        {
            format!(
                "Private message sent to {}.",
                pending
                    .message
                    .to
                    .as_deref()
                    .ok_or("Private message has no recipient.")?
            )
        } else {
            String::new()
        };
        Ok((pending, reply))
    }
}

pub(super) async fn execute_text(
    app: &App,
    headers: HeaderMap,
    user: String,
    input: commands::Input,
) -> Result<(String, Option<Change>), EngineError> {
    execute(app, headers, user, MessageRequest::Text(input)).await
}

pub(super) async fn execute_operation(
    app: &App,
    headers: HeaderMap,
    user: String,
    input: Input,
) -> Result<(String, Option<Change>), EngineError> {
    execute(app, headers, user, MessageRequest::Operation(input)).await
}

// Keep accepted native writes alive through publication if the socket closes.
async fn execute(
    app: &App,
    headers: HeaderMap,
    user: String,
    input: MessageRequest,
) -> Result<(String, Option<Change>), EngineError> {
    let (identity, (captured_revision, plan)) = match &input {
        MessageRequest::Text(command) => {
            capture(app, headers, user.clone(), command, {
                let input = input.clone();
                move |engine, text| {
                    Ok((
                        engine.revision,
                        input.plan(engine, &user, MessageContent::Text(text))?,
                    ))
                }
            })
            .await?
        }
        MessageRequest::Operation(operation) => {
            let operation = operation.operation.clone();
            let input = input.clone();
            let config = app.config.clone();
            app.inspect_engine(move |engine, _| -> Result<_, EngineError> {
                let identity = identify_browser(engine, config, headers, user)?;
                let plan = input.plan(
                    engine,
                    &identity.user,
                    MessageContent::Operation(&operation),
                )?;
                Ok((identity, (engine.revision, plan)))
            })
            .await?
        }
    };
    let _account_permit = app
        .admission
        .http(identity.account.clone())
        .map_err(EngineError::Unavailable)?;
    let mut resolved_original = None;
    let id = match &plan {
        MessagePlan::Append(id) => id.clone(),
        MessagePlan::Action(plan) => match &plan.conversation {
            Some(id) => id.clone(),
            None => {
                let (id, message) = plan
                    .history
                    .locate_async(&plan.action.id)
                    .await?
                    .ok_or("Message not found in this conversation.")?;
                resolved_original = Some(message);
                id
            }
        },
    };
    let ordering = app.mutations.conversation(id.clone()).await?;
    let _audit = if matches!(&plan, MessagePlan::Action(plan) if plan.action.is_retraction()) {
        Some(app.mutations.audit().await?)
    } else {
        None
    };
    let media_input = input.clone();
    let (pending, reply) = match plan {
        MessagePlan::Append(_) => {
            app.with_conversation(&ordering, {
                let identity = identity.clone();
                move |engine| -> Result<_, EngineError> {
                    input.phase(engine, &identity, |engine, text| {
                        let (pending, reply) =
                            input.prepare_append(engine, &identity.user, text)?;
                        if pending.conversation != id {
                            return Err(EngineError::Conflict(
                                "Conversation changed; retry the operation.".into(),
                            ));
                        }
                        Ok((Some(PreparedWrite::Message(Box::new(pending))), reply))
                    })
                }
            })
            .await?
        }
        MessagePlan::Action(plan) => {
            let unchanged = app
                .with_conversation(&ordering, {
                    let identity = identity.clone();
                    let action = plan.action.clone();
                    let input = input.clone();
                    let id = id.clone();
                    move |engine| -> Result<_, EngineError> {
                        input.phase(engine, &identity, |engine, _| {
                            engine.authorize_browser_action(
                                &identity.user,
                                input.room(),
                                &action,
                                &id,
                            )?;
                            Ok(engine.revision == captured_revision)
                        })
                    }
                })
                .await?;
            let original = match resolved_original.filter(|_| unchanged) {
                Some(original) => original,
                None => plan
                    .history
                    .locate_async(&plan.action.id)
                    .await?
                    .filter(|(conversation, _)| conversation == &id)
                    .map(|(_, message)| message)
                    .ok_or("Message not found in this conversation (it may have expired).")?,
            };
            app.with_conversation(&ordering, {
                let identity = identity.clone();
                move |engine| -> Result<_, EngineError> {
                    input.phase(engine, &identity, |engine, _| {
                        if plan.action.is_retraction() {
                            engine
                                .prepare_browser_retraction(
                                    &identity.user,
                                    input.room(),
                                    &plan.action,
                                    &id,
                                    &original,
                                )
                                .map(|pending| {
                                    (
                                        Some(PreparedWrite::History(pending)),
                                        "Message deleted.".into(),
                                    )
                                })
                        } else {
                            engine
                                .prepare_browser_action(
                                    &identity.user,
                                    input.room(),
                                    plan.action,
                                    &id,
                                    original,
                                    input.markdown(),
                                )
                                .map(|(pending, reply)| {
                                    (
                                        pending.map(|pending| {
                                            PreparedWrite::Message(Box::new(pending))
                                        }),
                                        reply,
                                    )
                                })
                        }
                    })
                }
            })
            .await?
        }
    };
    let Some(pending) = pending else {
        return Ok((reply, None));
    };
    commit_write(app, &ordering, identity, media_input, pending, reply).await
}

async fn commit_write(
    app: &App,
    ordering: &mutations::ConversationPermit,
    identity: auth::Identity,
    media_input: MessageRequest,
    pending: PreparedWrite,
    reply: String,
) -> Result<(String, Option<Change>), EngineError> {
    let pending = match pending {
        PreparedWrite::Message(pending) => *pending,
        PreparedWrite::History(pending) => {
            pending.save().await?;
            let changes = app.changes.clone();
            return app
                .with_conversation(ordering, move |engine| -> Result<_, EngineError> {
                    let effect = engine.publish_history(pending)?;
                    if let Some(change) = Change::command(effect) {
                        let _ = changes.send(change);
                    }
                    identity.verify(engine)?;
                    Ok((reply, None))
                })
                .await;
        }
    };
    let media = pending.media_records().await?;
    let pending = if media.is_empty() {
        pending
    } else {
        app.with_conversation(ordering, {
            let identity = identity.clone();
            move |engine| -> Result<_, EngineError> {
                media_input.phase(engine, &identity, |engine, _| {
                    engine.validate_append_media(&pending, &media)?;
                    Ok(pending)
                })
            }
        })
        .await?
    };
    let commit = pending.save(None).await?;
    let changes = app.changes.clone();
    app.with_conversation(ordering, move |engine| -> Result<_, EngineError> {
        let id = pending.conversation.clone();
        let created = pending.creates_conversation();
        engine.publish_message(pending, commit)?;
        let change = if created {
            Change::Metadata(engine.metadata_change())
        } else {
            Change::Conversation(id)
        };
        let _ = changes.send(change);
        identity.verify(engine)?;
        Ok((reply, None))
    })
    .await
}
