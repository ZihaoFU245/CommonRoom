//! Private control and event sockets.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::backend::actions;
use crate::error::{Error, Result};
use crate::fs::ChatFs;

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

async fn events_connection(fs: ChatFs, stream: UnixStream) -> Result<()> {
    let mut receiver = fs.inner.events.subscribe();
    let (_, mut write) = stream.into_split();
    write.write_all(b"ready\n").await.map_err(Error::Io)?;
    loop {
        match receiver.recv().await {
            Ok(line) => {
                write.write_all(line.as_bytes()).await.map_err(Error::Io)?;
                if !line.ends_with('\n') {
                    write.write_all(b"\n").await.map_err(Error::Io)?;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                // A subscriber that cannot keep up gets a resync marker and is
                // disconnected rather than handed an incomplete stream.
                let _ = write.write_all(b"resync\tlocal\tlagged\n").await;
                return Ok(());
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
        }
    }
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
