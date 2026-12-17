//! Private control and event sockets.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::api::types::BotCommand;
use crate::backend::actions;
use crate::error::{Error, Result};
use crate::fs::ChatFs;

const MAX_EVENT_COMMAND_BYTES: usize = 256 * 1024;

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub conversation: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub argv: Vec<String>,
    /// Base64 so arbitrary body bytes cross the control protocol unchanged.
    #[serde(default)]
    pub stdin: String,
    #[serde(default)]
    pub upstream: bool,
    /// The invoking process's working directory, used to resolve relative
    /// attachment arguments (`send --attach`).
    #[serde(default)]
    pub cwd: Option<PathBuf>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Response {
    pub ok: bool,
    #[serde(default)]
    pub stdout: String,
    #[serde(default)]
    pub stderr: String,
}

pub fn socket_path(runtime_dir: &Path) -> std::path::PathBuf {
    runtime_dir.join("control.sock")
}

pub fn event_socket_path(runtime_dir: &Path) -> std::path::PathBuf {
    runtime_dir.join("events.sock")
}

pub async fn serve(fs: ChatFs, listener: UnixListener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let fs = fs.clone();
                tokio::spawn(async move {
                    if let Err(error) = handle(fs, stream).await {
                        tracing::debug!(%error, "control connection ended");
                    }
                });
            }
            Err(error) => {
                tracing::warn!(%error, "control socket accept failed");
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    }
}

async fn handle(fs: ChatFs, stream: UnixStream) -> Result<()> {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let Some(line) = lines.next_line().await.map_err(Error::Io)? else {
        return Ok(());
    };
    let request: Request = serde_json::from_str(&line)
        .map_err(|error| Error::invalid(format!("invalid control request: {error}")))?;
    if request.action == "watch" {
        return stream_events(&fs, request.upstream, &mut write).await;
    }
    let response = match dispatch(&fs, &request).await {
        Ok(stdout) => Response {
            ok: true,
            stdout,
            stderr: String::new(),
        },
        Err(error) => Response {
            ok: false,
            stdout: String::new(),
            stderr: format!("{error}\n"),
        },
    };
    let encoded = serde_json::to_vec(&response)
        .map_err(|error| Error::invalid(format!("cannot encode response: {error}")))?;
    write.write_all(&encoded).await.map_err(Error::Io)?;
    write.write_all(b"\n").await.map_err(Error::Io)?;
    write.shutdown().await.map_err(Error::Io)?;
    Ok(())
}

async fn dispatch(fs: &ChatFs, request: &Request) -> Result<String> {
    match request.action.as_str() {
        "status" => Ok(status(fs)),
        "ping" => Ok("chatfsd\n".to_owned()),
        action => {
            let stdin = actions::decode_stdin(&request.stdin)?;
            let inferred = if request.conversation.is_none() && !action.starts_with("native:") {
                fs.conversation_for_cwd(request.cwd.as_deref())
            } else {
                None
            };
            actions::execute(
                fs,
                action,
                request.conversation.as_deref().or(inferred.as_deref()),
                request.message.as_deref(),
                &request.argv,
                &stdin,
                request.cwd.as_deref(),
            )
            .await
        }
    }
}

fn status(fs: &ChatFs) -> String {
    let mut out = String::new();
    let snapshot = fs.snapshot();
    let state = match fs.require_session() {
        Err(_) => "authentication-required",
        Ok(()) if fs.connected() => "connected",
        Ok(()) => "reconnecting",
    };
    out.push_str(&format!(
        "connected\t{}\nconnection\t{state}\n",
        if state == "connected" { "yes" } else { "no" }
    ));
    if let Some(snapshot) = snapshot {
        out.push_str(&format!(
            "account\t{}\t{}\n",
            snapshot.username, snapshot.account.id
        ));
        out.push_str(&format!("rooms\t{}\n", snapshot.conversations.len()));
    } else {
        out.push_str("account\tunavailable\n");
    }
    out.push_str(&format!("nodes\t{}\n", fs.node_count()));
    for (key, pending) in fs.pending() {
        out.push_str(&format!(
            "{}\t{}\t{}\t{}\n",
            if pending.replayable_at(fs.now()) {
                "pending"
            } else {
                "needs-review"
            },
            key,
            pending.description,
            pending.since
        ));
    }
    out
}

async fn stream_events(
    fs: &ChatFs,
    upstream: bool,
    write: &mut tokio::net::unix::OwnedWriteHalf,
) -> Result<()> {
    let mut receiver = if upstream {
        fs.inner.events.subscribe_upstream()
    } else {
        fs.inner.events.subscribe()
    };
    write.write_all(b"ready\n").await.map_err(Error::Io)?;
    loop {
        match receiver.recv().await {
            Ok(line) => {
                trace_event(&line);
                write.write_all(line.as_bytes()).await.map_err(Error::Io)?;
                if !line.ends_with('\n') {
                    write.write_all(b"\n").await.map_err(Error::Io)?;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                // Close the watcher instead of serving an incomplete stream;
                // the client must reconnect and reconcile from the mount.
                let line = format!("resync\tlocal\t{skipped}\n");
                let _ = write.write_all(line.as_bytes()).await;
                return Ok(());
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
}

fn trace_event(line: &str) {
    tracing::trace!(event = %line.trim_end(), "local event");
}

pub async fn serve_events(fs: ChatFs, listener: UnixListener) {
    loop {
        match listener.accept().await {
            Ok((stream, _)) => {
                let fs = fs.clone();
                tokio::spawn(async move {
                    if let Err(error) = events_connection(fs, stream).await {
                        tracing::debug!(%error, "event connection ended");
                    }
                });
            }
            Err(error) => {
                tracing::warn!(%error, "event socket accept failed");
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum EventCommand {
    PublishCommands {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        commands: Vec<BotCommand>,
        #[serde(default)]
        conversations: BTreeMap<String, Vec<BotCommand>>,
    },
    ClearCommands {
        #[serde(default)]
        id: Option<String>,
    },
    CommandsReady {
        #[serde(default)]
        id: Option<String>,
    },
    CommandsResponse {
        id: String,
        #[serde(default)]
        commands: Vec<BotCommand>,
    },
    CommandsChanged {
        #[serde(default)]
        id: Option<String>,
    },
    Activity {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        state: String,
        #[serde(default)]
        draft: Option<String>,
        #[serde(default)]
        run_id: Option<String>,
    },
    Send {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        text: String,
        #[serde(default)]
        reply_to: Option<String>,
        #[serde(default = "crate::api::types::default_true")]
        markdown: bool,
    },
    React {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        message: String,
        reaction: String,
        #[serde(default = "crate::api::types::default_true")]
        active: bool,
    },
    Edit {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        message: String,
        text: String,
    },
    Delete {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        message: String,
    },
    Read {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        through: u64,
        #[serde(default)]
        acknowledge_shared_unread: bool,
    },
    MessageContext {
        #[serde(default)]
        id: Option<String>,
        conversation: String,
        message: String,
    },
    Command {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        conversation: Option<String>,
        command: String,
    },
    Status {
        #[serde(default)]
        id: Option<String>,
    },
}

async fn events_connection(fs: ChatFs, stream: UnixStream) -> Result<()> {
    let (read, write) = stream.into_split();
    let fs = &fs;
    pump_events(
        fs.inner.events.subscribe(),
        read,
        write,
        |line| async move { handle_event_command(fs, &line).await },
    )
    .await
}

async fn pump_events<F: Future<Output = String>>(
    mut receiver: tokio::sync::broadcast::Receiver<String>,
    read: impl tokio::io::AsyncRead + Unpin,
    mut write: impl tokio::io::AsyncWrite + Unpin,
    mut handle: impl FnMut(String) -> F,
) -> Result<()> {
    let mut reader = BufReader::new(read);
    write.write_all(b"ready\n").await.map_err(Error::Io)?;
    loop {
        // Keep one command in flight per connection. Forwarding an event must
        // never restart a partial read or cancel a running mutation.
        let next_reply = async {
            while let Some(raw) = read_limited_line(&mut reader).await? {
                if !raw.trim().is_empty() {
                    return Ok(handle(raw).await);
                }
            }
            // Subscribers may close their write half and keep watching.
            std::future::pending::<Result<String>>().await
        };
        tokio::pin!(next_reply);
        loop {
            tokio::select! {
                reply = &mut next_reply => {
                    let close = reply.is_err();
                    let line = reply.unwrap_or_else(|error| format_ack(None, Err(error)));
                    write.write_all(line.as_bytes()).await.map_err(Error::Io)?;
                    if close {
                        return Ok(());
                    }
                    break;
                }
                event = receiver.recv() => match event {
                    Ok(line) => {
                        write.write_all(line.as_bytes()).await.map_err(Error::Io)?;
                        if !line.ends_with('\n') {
                            write.write_all(b"\n").await.map_err(Error::Io)?;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = write.write_all(b"resync\tlocal\tlagged\n").await;
                        return Ok(());
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
        }
    }
}

async fn read_limited_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<String>> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(Error::Io)?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(buf)
                .map(Some)
                .map_err(|_| Error::invalid("event socket command must be valid UTF-8"));
        }
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            if buf.len().saturating_add(newline) > MAX_EVENT_COMMAND_BYTES {
                return Err(Error::invalid("event socket command exceeds 256 KiB"));
            }
            buf.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            return String::from_utf8(buf)
                .map(Some)
                .map_err(|_| Error::invalid("event socket command must be valid UTF-8"));
        }
        if buf.len().saturating_add(available.len()) > MAX_EVENT_COMMAND_BYTES {
            return Err(Error::invalid("event socket command exceeds 256 KiB"));
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

async fn handle_event_command(fs: &ChatFs, raw: &str) -> String {
    let command: EventCommand = match serde_json::from_str(raw) {
        Ok(command) => command,
        Err(error) => {
            return format_ack(
                None,
                Err(Error::invalid(format!("invalid event command: {error}"))),
            );
        }
    };
    let req_id = command.request_id().map(str::to_owned);
    let outcome = execute_event_command(fs, command).await;
    format_ack(req_id.as_deref(), outcome)
}

impl EventCommand {
    fn request_id(&self) -> Option<&str> {
        match self {
            Self::PublishCommands { id, .. }
            | Self::ClearCommands { id }
            | Self::CommandsReady { id }
            | Self::CommandsChanged { id }
            | Self::Activity { id, .. }
            | Self::Send { id, .. }
            | Self::React { id, .. }
            | Self::Edit { id, .. }
            | Self::Delete { id, .. }
            | Self::Read { id, .. }
            | Self::MessageContext { id, .. }
            | Self::Command { id, .. }
            | Self::Status { id } => id.as_deref(),
            Self::CommandsResponse { id, .. } => Some(id.as_str()),
        }
    }
}

async fn execute_event_command(fs: &ChatFs, command: EventCommand) -> Result<Value> {
    match command {
        EventCommand::PublishCommands {
            commands,
            conversations,
            ..
        } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("command publishing requires a bot mount"))?;
            let mut resolved = BTreeMap::new();
            for (key, list) in conversations {
                let id = fs
                    .resolve_conversation(&key)
                    .ok_or_else(|| Error::not_found(format!("unknown conversation `{key}`")))?;
                resolved.insert(id, list);
            }
            let was_ready = {
                let mut catalogue = bot
                    .catalogue
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let was_ready = catalogue.is_ready();
                catalogue.managed = true;
                catalogue.manual_ready = false;
                catalogue.default_commands = commands;
                catalogue.per_conversation = resolved;
                was_ready
            };
            let frame = if was_ready {
                json!({"kind": "commands_changed"})
            } else {
                json!({"kind": "commands_ready"})
            };
            let _ = bot.send_ws(frame);
            Ok(json!({"ok": true}))
        }
        EventCommand::ClearCommands { .. } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("command publishing requires a bot mount"))?;
            let changed = bot
                .catalogue
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clear_commands();
            if changed {
                let _ = bot.send_ws(json!({"kind": "commands_changed"}));
            }
            Ok(json!({"ok": true}))
        }
        EventCommand::CommandsReady { .. } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("commands_ready requires a bot mount"))?;
            {
                let mut catalogue = bot
                    .catalogue
                    .write()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                catalogue.managed = false;
                catalogue.manual_ready = true;
            }
            bot.send_ws(json!({"kind": "commands_ready"}))?;
            Ok(json!({"ok": true}))
        }
        EventCommand::CommandsResponse { id, commands } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("commands_response requires a bot mount"))?;
            bot.send_ws(json!({
                "kind": "commands_response",
                "id": id,
                "commands": commands,
            }))?;
            Ok(json!({"ok": true}))
        }
        EventCommand::CommandsChanged { .. } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("commands_changed requires a bot mount"))?;
            bot.send_ws(json!({"kind": "commands_changed"}))?;
            Ok(json!({"ok": true}))
        }
        EventCommand::Activity {
            conversation,
            state,
            draft,
            run_id,
            ..
        } => {
            let bot = fs
                .inner
                .api
                .bot
                .as_ref()
                .ok_or_else(|| Error::unsupported("activity requires a bot mount"))?;
            if !matches!(state.as_str(), "working" | "idle") {
                return Err(Error::invalid("activity state must be working or idle"));
            }
            let conversation_id = fs
                .resolve_conversation(&conversation)
                .ok_or_else(|| Error::not_found("conversation is not visible"))?;
            let mut frame = json!({
                "kind": "activity",
                "conversation_id": conversation_id,
                "state": state,
            });
            if let Some(draft) = draft {
                frame["draft"] = json!(draft);
            }
            if let Some(run_id) = run_id {
                frame["run_id"] = json!(run_id);
            }
            bot.send_ws(frame)?;
            Ok(json!({"ok": true}))
        }
        EventCommand::Send {
            conversation,
            text,
            reply_to,
            markdown,
            ..
        } => {
            let mut argv = Vec::new();
            if let Some(reply_to) = reply_to {
                argv.push("--reply".to_owned());
                argv.push(reply_to);
            }
            if !markdown {
                argv.push("--plain-text".to_owned());
            }
            argv.push("--".to_owned());
            argv.push(text);
            let output =
                actions::execute(fs, "send", Some(&conversation), None, &argv, &[], None).await?;
            Ok(json!({"result": output.trim_end()}))
        }
        EventCommand::React {
            conversation,
            message,
            reaction,
            active,
            ..
        } => {
            let mode = if active { "add" } else { "remove" };
            let output = actions::execute(
                fs,
                "react",
                Some(&conversation),
                Some(&message),
                &[mode.to_owned(), reaction],
                &[],
                None,
            )
            .await?;
            Ok(json!({"result": output.trim_end()}))
        }
        EventCommand::Edit {
            conversation,
            message,
            text,
            ..
        } => {
            let output = actions::execute(
                fs,
                "edit",
                Some(&conversation),
                Some(&message),
                &["--".to_owned(), text],
                &[],
                None,
            )
            .await?;
            Ok(json!({"result": output.trim_end()}))
        }
        EventCommand::Delete {
            conversation,
            message,
            ..
        } => {
            let output = actions::execute(
                fs,
                "delete",
                Some(&conversation),
                Some(&message),
                &[],
                &[],
                None,
            )
            .await?;
            Ok(json!({"result": output.trim_end()}))
        }
        EventCommand::Read {
            conversation,
            through,
            acknowledge_shared_unread,
            ..
        } => {
            if fs.config().read_only {
                return Err(Error::ReadOnly);
            }
            if fs.inner.api.is_user() {
                return Err(Error::unsupported("read cursor API requires a bot mount"));
            }
            if !acknowledge_shared_unread {
                return Err(Error::invalid(
                    "read cursor updates require acknowledge_shared_unread: true",
                ));
            }
            let conversation_id = fs
                .resolve_conversation(&conversation)
                .ok_or_else(|| Error::not_found("conversation is not visible"))?;
            fs.inner.api.mark_read(&conversation_id, through).await?;
            Ok(json!({"ok": true}))
        }
        EventCommand::MessageContext {
            conversation,
            message,
            ..
        } => {
            if fs.inner.api.is_user() {
                return Err(Error::unsupported("message_context requires a bot mount"));
            }
            let conversation_id = fs
                .resolve_conversation(&conversation)
                .ok_or_else(|| Error::not_found("conversation is not visible"))?;
            let message_id = message.rsplit('/').next().unwrap_or(&message);
            fs.inner
                .api
                .message_context(&conversation_id, message_id)
                .await
        }
        EventCommand::Command {
            conversation,
            command,
            ..
        } => {
            let mut parts = command.split_whitespace();
            let first = parts
                .next()
                .ok_or_else(|| Error::invalid("command cannot be empty"))?;
            let name = first.trim_start_matches('/');
            if name.is_empty() {
                return Err(Error::invalid("command name cannot be empty"));
            }
            let argv: Vec<String> = parts.map(str::to_owned).collect();
            let output = actions::execute(
                fs,
                &format!("native:{name}"),
                conversation.as_deref(),
                None,
                &argv,
                &[],
                None,
            )
            .await?;
            Ok(json!({"result": output.trim_end()}))
        }
        EventCommand::Status { .. } => {
            let state = match fs.require_session() {
                Err(_) => "authentication-required",
                Ok(()) if fs.connected() => "connected",
                Ok(()) => "reconnecting",
            };
            let snapshot = fs.snapshot();
            let account = snapshot.as_ref().map(|s| {
                json!({
                    "id": s.account.id,
                    "username": s.username,
                })
            });
            let rooms = snapshot
                .as_ref()
                .map_or(0, |snapshot| snapshot.conversations.len());
            let expires = fs
                .inner
                .api
                .bot
                .as_ref()
                .and_then(|bot| *bot.expires.borrow());
            Ok(json!({
                "connected": state == "connected",
                "connection": state,
                "account": account,
                "rooms": rooms,
                "pending": fs.pending().len(),
                "auto_renew": fs.inner.api.can_renew_bot(),
                "expires": expires,
            }))
        }
    }
}

fn format_ack(id: Option<&str>, result: Result<Value>) -> String {
    let id = sanitize_field(id.unwrap_or("-"));
    match result {
        Ok(value) => format!("ack\t{id}\tok\t{value}\n"),
        Err(error) => format!("ack\t{id}\terror\t{}\n", sanitize_field(&error.to_string())),
    }
}

fn sanitize_field(value: &str) -> String {
    value
        .chars()
        .map(|ch| {
            if matches!(ch, '\t' | '\n' | '\r') {
                ' '
            } else {
                ch
            }
        })
        .collect()
}

/// Client side used by `__invoke` and `__chatctl`.
pub async fn call(runtime_dir: &Path, request: &Request) -> Result<Response> {
    let mut stream = UnixStream::connect(socket_path(runtime_dir))
        .await
        .map_err(|error| Error::unavailable(format!("daemon is not running: {error}")))?;
    let encoded = serde_json::to_vec(request)
        .map_err(|error| Error::invalid(format!("cannot encode request: {error}")))?;
    stream.write_all(&encoded).await.map_err(Error::Io)?;
    stream.write_all(b"\n").await.map_err(Error::Io)?;
    let mut lines = BufReader::new(stream).lines();
    let Some(line) = lines.next_line().await.map_err(Error::Io)? else {
        return Err(Error::unavailable(
            "daemon closed the control socket".to_owned(),
        ));
    };
    serde_json::from_str(&line)
        .map_err(|error| Error::invalid(format!("invalid response: {error}")))
}

pub async fn call_watch(runtime_dir: &Path, upstream: bool) -> Result<()> {
    let mut stream = UnixStream::connect(socket_path(runtime_dir))
        .await
        .map_err(|error| Error::unavailable(format!("daemon is not running: {error}")))?;
    let request = Request {
        action: "watch".to_owned(),
        upstream,
        ..Request::default()
    };
    let encoded = serde_json::to_vec(&request)
        .map_err(|error| Error::invalid(format!("cannot encode request: {error}")))?;
    stream.write_all(&encoded).await.map_err(Error::Io)?;
    stream.write_all(b"\n").await.map_err(Error::Io)?;
    let mut stdout = tokio::io::stdout();
    tokio::io::copy(&mut stream, &mut stdout)
        .await
        .map_err(Error::Io)?;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn clearing_before_publish_preserves_initial_registration() {
        let mut catalogue = crate::api::auth::CommandCatalogue::default();
        assert!(!catalogue.clear_commands());
        assert!(!catalogue.is_ready());
        catalogue.manual_ready = true;
        assert!(catalogue.clear_commands());
        assert!(catalogue.managed);
        assert!(!catalogue.manual_ready);
    }

    #[tokio::test]
    async fn events_preserve_partial_commands_and_order_while_busy() {
        let (events, receiver) = tokio::sync::broadcast::channel(8);
        let (client, server) = tokio::io::duplex(128);
        let (read, write) = tokio::io::split(server);
        let (input, mut output) = tokio::io::split(client);
        let mut lines = BufReader::new(input).lines();
        let busy = tokio::sync::Notify::new();
        let resume = tokio::sync::Notify::new();
        let pump = pump_events(receiver, read, write, |line| {
            let (busy, resume) = (&busy, &resume);
            async move {
                if line == "first" {
                    busy.notify_one();
                    resume.notified().await;
                }
                format!("ack {line}\n")
            }
        });
        let client = async {
            assert_eq!(
                lines.next_line().await.expect("ready").as_deref(),
                Some("ready")
            );
            output.write_all(b"fir").await.expect("partial");
            tokio::task::yield_now().await;
            events.send("partial".into()).expect("event");
            assert_eq!(
                lines.next_line().await.expect("event").as_deref(),
                Some("partial")
            );
            output.write_all(b"st\nsecond\n").await.expect("commands");
            output.shutdown().await.expect("half close");
            busy.notified().await;
            events.send("busy".into()).expect("event");
            assert_eq!(
                lines.next_line().await.expect("event").as_deref(),
                Some("busy")
            );
            resume.notify_one();
            for expected in ["ack first", "ack second"] {
                assert_eq!(
                    lines.next_line().await.expect("reply").as_deref(),
                    Some(expected)
                );
            }
            events.send("watching".into()).expect("event");
            assert_eq!(
                lines.next_line().await.expect("event").as_deref(),
                Some("watching")
            );
            drop(events);
        };
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            let (result, ()) = tokio::join!(pump, client);
            result.expect("pump");
        })
        .await
        .expect("socket stalled");
    }

    #[test]
    fn event_commands_parse_publish_activity_and_chat_requests() {
        let publish: EventCommand = serde_json::from_str(
            r#"{"kind":"publish_commands","id":"c1","commands":[{"name":"/ping","usage":"/ping","description":"Check health","operator_only":true}],"conversations":{"lobby":[{"name":"/status","usage":"/status","description":"Room status"}]}}"#,
        )
        .expect("publish_commands");
        assert_eq!(publish.request_id(), Some("c1"));

        let activity: EventCommand = serde_json::from_str(
            r#"{"kind":"activity","id":"a1","conversation":"lobby","state":"working","draft":"Thinking...","run_id":"run-1"}"#,
        )
        .expect("activity");
        assert_eq!(activity.request_id(), Some("a1"));

        let send: EventCommand = serde_json::from_str(
            r#"{"kind":"send","id":"s1","conversation":"lobby","text":"Hello","markdown":false}"#,
        )
        .expect("send");
        assert_eq!(send.request_id(), Some("s1"));

        let context: EventCommand = serde_json::from_str(
            r#"{"kind":"message_context","id":"m1","conversation":"lobby","message":"alice/msg-1"}"#,
        )
        .expect("message_context");
        assert_eq!(context.request_id(), Some("m1"));
    }

    #[test]
    fn ack_sanitizes_control_delimiters() {
        let line = format_ack(Some("id\t1"), Err(Error::invalid("bad\nline\tvalue")));
        assert_eq!(line, "ack\tid 1\terror\tbad line value\n");
    }

    #[test]
    fn bot_frames_handle_null_and_string_ids_and_commands_request() {
        let null_err: crate::api::types::Frame = serde_json::from_str(
            r#"{"kind":"error","id":null,"error":{"code":"forbidden","message":"denied","retryable":false}}"#,
        )
        .expect("null error id");
        assert!(matches!(null_err, crate::api::types::Frame::Error { .. }));

        let str_err: crate::api::types::Frame = serde_json::from_str(
            r#"{"kind":"error","id":"req-123","error":{"code":"invalid_request","message":"bad","retryable":false}}"#,
        )
        .expect("string error id");
        assert!(matches!(str_err, crate::api::types::Frame::Error { .. }));

        let req: crate::api::types::Frame = serde_json::from_str(
            r#"{"kind":"commands_request","id":"req-456","conversation_id":"room-1"}"#,
        )
        .expect("commands_request");
        assert!(matches!(
            req,
            crate::api::types::Frame::CommandsRequest(ref frame)
                if frame.id == "req-456" && frame.conversation_id == "room-1"
        ));

        let ack: crate::api::types::Frame =
            serde_json::from_str(r#"{"kind":"config_ack","id":null}"#).expect("config_ack");
        assert!(matches!(
            ack,
            crate::api::types::Frame::ConfigAck { id: None }
        ));
    }
}
