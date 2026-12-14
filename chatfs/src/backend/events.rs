//! WebSocket supervisor: keeps the local projection warm and publishes events.

use std::sync::Arc;
use std::time::Duration;

use futures_util::SinkExt;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;

use crate::api::types::Frame;
use crate::error::{Error, Result};
use crate::fs::ChatFs;

const RECONNECT_DELAY: Duration = Duration::from_secs(1);

pub fn spawn(
    fs: ChatFs,
) -> (
    tokio::task::JoinHandle<()>,
    tokio::sync::oneshot::Receiver<crate::error::Result<()>>,
) {
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move { run(fs, Some(ready_tx)).await });
    (task, ready_rx)
}

async fn run(
    fs: ChatFs,
    mut ready: Option<tokio::sync::oneshot::Sender<crate::error::Result<()>>>,
) {
    let mut recovered = false;
    loop {
        let session_result = if fs.inner.api.is_user() {
            browser_session(&fs, recovered, &mut ready).await
        } else {
            session(&fs, recovered, &mut ready).await
        };
        fs.set_connected(false);
        if let Some(browser) = &fs.inner.api.browser {
            *browser
                .actions
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
            if browser.revoked.is_cancelled() {
                if let Some(sender) = ready.take() {
                    let _ = sender.send(Err(Error::Authentication));
                }
                return;
            }
        }
        match session_result {
            Ok(()) => {
                if let Some(sender) = ready.take() {
                    let _ = sender.send(Err(crate::error::Error::unavailable(
                        "event socket closed before it became ready".to_owned(),
                    )));
                    return;
                }
            }
            Err(error) => {
                if let Some(sender) = ready.take() {
                    let _ = sender.send(Err(error));
                    return;
                }
                tracing::warn!(%error, "websocket session ended");
            }
        }
        recovered = true;
        fs.publish_event("disconnected\n".to_owned());
        tokio::time::sleep(RECONNECT_DELAY).await;
    }
}

const SOCKET_IDLE: Duration = Duration::from_secs(60);
const ACTION_DEADLINE: Duration = Duration::from_secs(30);

struct Submitted {
    id: u64,
    reply: Option<oneshot::Sender<Result<String>>>,
}

impl Drop for Submitted {
    fn drop(&mut self) {
        if let Some(reply) = self.reply.take() {
            let _ = reply.send(Err(Error::Uncertain));
        }
    }
}

async fn browser_session(
    fs: &ChatFs,
    recovered: bool,
    ready: &mut Option<oneshot::Sender<Result<()>>>,
) -> Result<()> {
    let api = &fs.inner.api;
    let browser = api.browser.as_ref().ok_or(Error::Authentication)?;
    let (sender, mut actions) = mpsc::channel::<crate::api::browser::Action>(1);
    let mut socket = tokio::time::timeout(Duration::from_secs(10), api.open_socket(None))
        .await
        .map_err(|_| Error::unavailable("websocket connection timed out"))??;
    // A replacement snapshot gives every reconnect an authoritative baseline.
    let mut snapshot =
        match tokio::time::timeout(Duration::from_secs(10), api.receive_frame(&mut socket)).await {
            Ok(Ok(Some(Frame::Snapshot(snapshot)))) => snapshot,
            Ok(Ok(Some(Frame::Error { text, .. }))) => return Err(Error::unavailable(text)),
            Ok(Err(error)) => return Err(error),
            _ => {
                return Err(Error::unavailable(
                    "event websocket sent no initial snapshot",
                ));
            }
        };
    browser.project(&mut snapshot)?;
    if recovered {
        fs.reset_history_cache().await;
    }
    fs.install_snapshot(Arc::from(snapshot)).await;
    fs.begin_event_session(Vec::new());
    fs.ensure_root().await?;
    *browser
        .actions
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(sender);
    fs.set_connected(true);
    if let Some(sender) = ready.take() {
        let _ = sender.send(Ok(()));
    }
    fs.publish_event("ready\n".to_owned());
    if recovered && let Some(snapshot) = fs.snapshot() {
        for conversation in &snapshot.conversations {
            if let Some(path) = fs.conversation_path(&conversation.id) {
                fs.publish_event(format!("resync\t{}\n", path.trim_start_matches('/')));
            }
        }
    }

    let mut next_id = 1u64;
    let mut pending: Option<Submitted> = None;
    let mut action_deadline = Instant::now();
    let mut idle_deadline = Instant::now() + SOCKET_IDLE;
    loop {
        tokio::select! {
            () = browser.revoked.cancelled() => return Err(Error::Authentication),
            () = tokio::time::sleep_until(action_deadline), if pending.is_some() => {
                return Err(Error::unavailable("websocket acknowledgement timed out"));
            }
            action = actions.recv(), if pending.is_none() => {
                let Some(mut action) = action else { return Ok(()); };
                if action.reply.is_closed() {
                    continue;
                }
                if let Err(error) = browser.require_session() {
                    let _ = action.reply.send(Err(error));
                    continue;
                }
                let id = next_id;
                next_id += 1;
                action.body["id"] = id.into();
                pending = Some(Submitted { id, reply: Some(action.reply) });
                action_deadline = Instant::now() + ACTION_DEADLINE;
                tokio::time::timeout_at(action_deadline, socket.send(Message::Text(action.body.to_string().into())))
                    .await
                    .map_err(|_| Error::unavailable("websocket write timed out"))?
                    .map_err(|_| Error::unavailable("websocket write failed"))?;
            }
            received = tokio::time::timeout_at(idle_deadline, api.receive_frame(&mut socket)) => {
                let Some(frame) = received.map_err(|_| Error::unavailable("websocket heartbeat timed out"))?? else {
                    return Ok(());
                };
                idle_deadline = Instant::now() + SOCKET_IDLE;
                match frame {
                    Frame::Snapshot(mut snapshot) => {
                        browser.project(&mut snapshot)?;
                        apply(fs, Frame::Snapshot(snapshot)).await?;
                    }
                    Frame::Notice { id, text } => acknowledge(&mut pending, id, Ok(text)),
                    Frame::Error { id, text, .. } if id != 0 => {
                        acknowledge(&mut pending, id, Err(Error::invalid(text)));
                    }
                    Frame::Error { text, .. } => return Err(Error::unavailable(text)),
                    frame => apply(fs, frame).await?,
                }
            }
        }
    }
}

fn acknowledge(pending: &mut Option<Submitted>, id: u64, result: Result<String>) {
    if pending.as_ref().is_some_and(|action| action.id == id)
        && let Some(mut action) = pending.take()
        && let Some(reply) = action.reply.take()
    {
        let _ = reply.send(result);
    }
}

async fn session(
    fs: &ChatFs,
    recovered: bool,
    ready: &mut Option<tokio::sync::oneshot::Sender<crate::error::Result<()>>>,
) -> crate::error::Result<()> {
    let resume = if recovered {
        fs.snapshot().and_then(|snapshot| snapshot.resume.clone())
    } else {
        None
    };
    let socket = match resume.as_deref() {
        Some(token) => match fs.inner.api.open_socket(Some(token)).await {
            Ok(socket) => socket,
            Err(error) => {
                tracing::warn!(%error, "websocket resume rejected; starting a fresh stream");
                fs.inner.api.open_socket(None).await?
            }
        },
        None => fs.inner.api.open_socket(None).await?,
    };
    let mut socket = socket;
    // The upgrade can succeed before the server starts presence or validates
    // the initial projection. Wait for that projection before opening FUSE.
    if ready.is_some() {
        match fs.inner.api.receive_frame(&mut socket).await? {
            Some(Frame::Snapshot(snapshot)) => {
                fs.install_snapshot(Arc::from(snapshot)).await;
            }
            Some(Frame::Error { error, .. }) => return Err(socket_error(error)),
            _ => {
                return Err(Error::unavailable(
                    "event websocket closed or sent no initial snapshot",
                ));
            }
        }
    }

    let refreshed = if recovered {
        let snapshot = fs.refresh_snapshot().await?;
        fs.reset_history_cache().await;
        Some(snapshot)
    } else {
        None
    };
    let baseline = fs
        .snapshot()
        .map(|snapshot| {
            snapshot
                .conversations
                .iter()
                .filter(|conversation| recovered || conversation.unread.is_none())
                .map(|conversation| conversation.id.clone())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    fs.begin_event_session(baseline);
    fs.ensure_root().await?;
    fs.set_connected(true);
    if let Some(sender) = ready.take() {
        let _ = sender.send(Ok(()));
    }
    fs.publish_event("ready\n".to_owned());
    if let Some(snapshot) = refreshed {
        for conversation in &snapshot.conversations {
            if let Some(path) = fs.conversation_path(&conversation.id) {
                fs.publish_event(format!("resync\t{}\n", path.trim_start_matches('/')));
            }
        }
    }
    loop {
        let Some(frame) = fs.inner.api.receive_frame(&mut socket).await? else {
            return Ok(());
        };
        apply(fs, frame).await?;
    }
}

fn socket_error(error: crate::api::types::ApiErrorBody) -> Error {
    Error::unavailable(format!(
        "event websocket returned {}: {}",
        error.code, error.message
    ))
}

async fn apply(fs: &ChatFs, frame: Frame) -> Result<()> {
    match frame {
        Frame::Snapshot(snapshot) => {
            fs.install_snapshot(Arc::from(snapshot)).await;
        }
        Frame::Error { error, .. } => return Err(socket_error(error)),
        Frame::Conversation(frame) => apply_conversation(fs, *frame).await,
        Frame::ConversationDelta(frame) => apply_delta(fs, *frame).await,
        Frame::Read { unread } => {
            for (view, cursor) in unread {
                if let Some(conversation) = fs.resolve_conversation(&view) {
                    publish_unread(fs, &conversation, cursor.count, false);
                }
            }
        }
        Frame::Presence(presence) => {
            fs.set_presence(presence.online);
            fs.publish_event("presence\n".to_owned());
        }
        Frame::Resumed(resumed) => {
            fs.publish_event(format!("resumed\t{}\n", resumed.instance));
        }
        Frame::Interrupt(interrupt) => {
            let conversation = fs
                .conversation_path(&interrupt.conversation_id)
                .unwrap_or_else(|| interrupt.conversation_id.clone());
            let conversation = conversation.trim_start_matches('/');
            fs.publish_event(format!(
                "interrupt\t{conversation}\t{}\t{}\n",
                interrupt.run_id, interrupt.requester.username
            ));
            fs.inner
                .events
                .publish_upstream(format!("interrupt\t{conversation}\n"));
        }
        Frame::Notice { .. } | Frame::Unknown => {}
    }
    Ok(())
}

/// Resolve a frame to a materialized conversation. A conversation created
/// after mount is absent from the local tree until the snapshot refreshes, so
/// refresh once and materialize the new room before applying its messages.
async fn resolve_frame_conversation(fs: &ChatFs, key: &str) -> Option<String> {
    if let Some(conversation) = fs.resolve_conversation(key) {
        return Some(conversation);
    }
    let snapshot = fs.refresh_snapshot().await.ok()?;
    let conversation = snapshot
        .conversations
        .iter()
        .find(|conversation| conversation.id == key)
        .map(|conversation| conversation.id.clone())?;
    fs.ensure_root().await.ok()?;
    let path = fs.conversation_path(&conversation)?;
    fs.mark_event_baseline(&conversation);
    fs.publish_event(format!("room\t{}\n", path.trim_start_matches('/')));
    Some(conversation)
}

async fn apply_conversation(fs: &ChatFs, frame: crate::api::types::ConversationFrame) {
    let key = if frame.id.is_empty() {
        frame.view.clone()
    } else {
        frame.id.clone()
    };
    if key.is_empty() {
        return;
    }
    let Some(conversation) = resolve_frame_conversation(fs, &key).await else {
        return;
    };
    let baseline = fs.claim_event_baseline(&conversation);
    let before = fs.tail_messages(&conversation).await;
    let before_by_id: std::collections::HashMap<String, crate::api::types::Message> = before
        .iter()
        .cloned()
        .map(|message| (message.id.clone(), message))
        .collect();
    let new_ids: std::collections::HashSet<String> = frame
        .messages
        .iter()
        .map(|message| message.id.clone())
        .collect();
    let minimum_sequence = frame
        .messages
        .iter()
        .map(|message| message.sequence)
        .min()
        .unwrap_or(0);
    for message in &frame.messages {
        fs.insert_message(&conversation, message.clone()).await;
    }
    for old in &before {
        if !new_ids.contains(&old.id) && old.sequence >= minimum_sequence {
            let path = message_path(fs, &conversation, old);
            fs.remove_message(&conversation, &old.id).await;
            if !baseline {
                fs.publish_event(format!("delete\t{path}\n"));
            }
        }
    }
    for message in &frame.messages {
        let Some(old) = before_by_id.get(&message.id) else {
            let path = message_path(fs, &conversation, message);
            if !baseline {
                fs.publish_event(format!("message\t{path}\n"));
                if fs.mentions_account(message) {
                    fs.publish_event(format!("mention\t{path}\n"));
                }
            }
            continue;
        };
        if !baseline && (old.text != message.text || (!old.edited && message.edited)) {
            fs.publish_event(format!(
                "edit\t{}\n",
                message_path(fs, &conversation, message)
            ));
        }
        if !baseline && old.reactions != message.reactions {
            fs.publish_event(format!(
                "reaction\t{}\n",
                message_path(fs, &conversation, message)
            ));
        }
    }
    if let Some(unread) = frame.unread {
        publish_unread(fs, &conversation, unread.count, baseline);
    }
    if fs.inner.api.is_user() {
        fs.invalidate_tail(&conversation).await;
    }
    fs.inner
        .events
        .publish_upstream(format!("conversation\t{conversation}\n"));
}

async fn apply_delta(fs: &ChatFs, frame: crate::api::types::ConversationDeltaFrame) {
    let key = if frame.id.is_empty() {
        frame.view.clone()
    } else {
        frame.id.clone()
    };
    if key.is_empty() {
        return;
    }
    let Some(conversation) = resolve_frame_conversation(fs, &key).await else {
        return;
    };
    // Deltas describe changes after a previously delivered baseline. They are
    // never used to replay that baseline, so their upserts are always events.
    let before = fs.tail_messages(&conversation).await;
    for sequence in &frame.removed {
        if let Some(old) = before.iter().find(|message| message.sequence == *sequence) {
            let path = message_path(fs, &conversation, old);
            fs.remove_message(&conversation, &old.id).await;
            fs.publish_event(format!("delete\t{path}\n"));
        }
    }
    let before_by_id: std::collections::HashMap<String, crate::api::types::Message> = before
        .iter()
        .cloned()
        .map(|message| (message.id.clone(), message))
        .collect();
    for message in &frame.upsert {
        fs.insert_message(&conversation, message.clone()).await;
        let Some(old) = before_by_id.get(&message.id) else {
            let path = message_path(fs, &conversation, message);
            fs.publish_event(format!("message\t{path}\n"));
            if fs.mentions_account(message) {
                fs.publish_event(format!("mention\t{path}\n"));
            }
            continue;
        };
        if old.text != message.text || (!old.edited && message.edited) {
            fs.publish_event(format!(
                "edit\t{}\n",
                message_path(fs, &conversation, message)
            ));
        }
        if old.reactions != message.reactions {
            fs.publish_event(format!(
                "reaction\t{}\n",
                message_path(fs, &conversation, message)
            ));
        }
    }
    if let Some(unread) = frame.unread {
        publish_unread(fs, &conversation, unread.count, false);
    }
    fs.inner
        .events
        .publish_upstream(format!("conversation\t{conversation}\n"));
}

fn publish_unread(fs: &ChatFs, conversation: &str, count: u64, baseline: bool) {
    let previous = fs.observe_unread(conversation, count);
    if !baseline && previous != Some(count) {
        let path = fs
            .conversation_path(conversation)
            .unwrap_or_else(|| conversation.to_owned());
        fs.publish_event(format!(
            "unread\t{}\t{count}\n",
            path.trim_start_matches('/')
        ));
    }
}

fn message_path(fs: &ChatFs, conversation: &str, message: &crate::api::types::Message) -> String {
    fs.message_path(conversation, message)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn acknowledgement_matches_request_and_disconnect_is_uncertain() {
        let (reply, mut response) = oneshot::channel();
        let mut pending = Some(Submitted {
            id: 5,
            reply: Some(reply),
        });
        acknowledge(&mut pending, 4, Ok("unrelated".to_owned()));
        assert!(matches!(
            response.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        acknowledge(&mut pending, 5, Ok("confirmed".to_owned()));
        assert_eq!(
            response.try_recv().expect("reply").expect("confirmation"),
            "confirmed"
        );
        assert!(pending.is_none());

        let (reply, mut response) = oneshot::channel();
        drop(Submitted {
            id: 6,
            reply: Some(reply),
        });
        assert!(matches!(response.try_recv(), Ok(Err(Error::Uncertain))));
    }
}
