//! Daemon lifecycle, sockets and FUSE mounting.

pub mod actions;
pub mod control;
pub mod events;
pub mod mount;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::UnixListener;

use crate::api::auth::BotCredential;
use crate::cli::{ChatctlArgs, InvokeArgs, InvokePathArgs};
use crate::config::Config;
use crate::error::{Error, Result};
use crate::fs::ChatFs;

const STARTUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub fn run_invoke(args: InvokeArgs) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(Error::Io)?;
    let stdin = actions::read_stdin(&args.action, &args.argv)?;
    let request = control::Request {
        action: args.action,
        conversation: args.conversation,
        message: args.message,
        argv: args.argv,
        stdin: actions::encode_stdin(&stdin),
        upstream: false,
        cwd: std::env::current_dir().ok(),
    };
    let response = runtime.block_on(control::call(&args.runtime_dir, &request))?;
    if !response.ok {
        return Err(Error::invalid(response.stderr.trim_end()));
    }
    print!("{}", response.stdout);
    Ok(())
}

/// Public `invoke <path>` entry point used by launchers installed outside the
/// mount. The daemon is located from the mount itself unless a runtime
/// directory is passed explicitly.
pub fn run_invoke_path(args: InvokePathArgs) -> Result<()> {
    let mut path = std::path::absolute(&args.path).map_err(Error::Io)?;
    let mut mountpoint = mount::find_mountpoint(&path);
    // Keep room command links intact so their path conveys context. Resolve
    // aliases and parent components only when the original path needs it.
    if mountpoint.is_none()
        || path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        if let Ok(resolved) = path.canonicalize() {
            mountpoint = mount::find_mountpoint(&resolved);
            path = resolved;
        } else if path
            .components()
            .any(|part| part == std::path::Component::ParentDir)
        {
            return Err(Error::invalid("cannot resolve the invocation path"));
        }
    }
    let mountpoint =
        mountpoint.or_else(|| std::env::var_os("CHATFS_MOUNTPOINT").map(PathBuf::from));
    let mountpoint = match mountpoint {
        Some(mountpoint) => mountpoint,
        None => {
            return Err(Error::invalid(format!(
                "`{}` is not on a ChatFS mount; pass --runtime-dir and run through the mount path",
                path.display()
            )));
        }
    };
    let runtime_dir = args
        .runtime_dir
        .or_else(|| std::env::var_os("CHATFS_RUNTIME_DIR").map(PathBuf::from))
        .or_else(|| {
            std::fs::read_link(mountpoint.join("events.sock"))
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf))
        })
        .unwrap_or_else(|| {
            crate::fs::state::runtime_directory(&mountpoint, rustix::process::geteuid().as_raw())
        });
    let invocation = parse_invocation(&mountpoint, &path)?;
    match invocation {
        PathInvocation::Chatctl => run_chatctl(ChatctlArgs {
            runtime_dir,
            argv: args.argv,
        }),
        PathInvocation::Action {
            action,
            conversation,
            message,
        } => {
            let stdin = actions::read_stdin(&action, &args.argv)?;
            let request = control::Request {
                action,
                conversation,
                message,
                argv: args.argv,
                stdin: actions::encode_stdin(&stdin),
                upstream: false,
                cwd: std::env::current_dir().ok(),
            };
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(Error::Io)?;
            let response = runtime.block_on(control::call(&runtime_dir, &request))?;
            if !response.ok {
                return Err(Error::invalid(response.stderr.trim_end()));
            }
            print!("{}", response.stdout);
            Ok(())
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PathInvocation {
    Chatctl,
    Action {
        action: String,
        conversation: Option<String>,
        message: Option<String>,
    },
}

fn parse_invocation(mountpoint: &Path, path: &Path) -> Result<PathInvocation> {
    let relative = path
        .strip_prefix(mountpoint)
        .map_err(|_| Error::invalid("invocation path is outside the ChatFS mount"))?;
    let parts: Vec<String> = relative
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.as_slice() == ["chatctl"] {
        return Ok(PathInvocation::Chatctl);
    }
    if parts.len() == 3 && parts[0] == "server" && parts[1] == "commands" {
        let name = crate::fs::paths::decode_name(&parts[2]).unwrap_or_else(|| parts[2].clone());
        return Ok(PathInvocation::Action {
            action: format!("native:{name}"),
            conversation: None,
            message: None,
        });
    }
    let (conversation, room_parts) = match parts.as_slice() {
        [direct, peer, rest @ ..] if direct == "direct" => (format!("/direct/{peer}"), rest),
        [room, rest @ ..] if room != "direct" => (format!("/{room}"), rest),
        _ => {
            return Err(Error::invalid(
                "invocation path does not name a conversation",
            ));
        }
    };
    let action = match room_parts {
        [commands, name] if commands == "commands" => {
            return Ok(PathInvocation::Action {
                action: format!(
                    "native:{}",
                    crate::fs::paths::decode_name(name).unwrap_or_else(|| name.clone())
                ),
                conversation: Some(conversation),
                message: None,
            });
        }
        [action] if matches!(action.as_str(), "send" | "read" | "upload") => action.clone(),
        [action] if action == "reply" => "room-reply".to_owned(),
        [messages, _, message_id, action]
            if messages == "messages"
                && matches!(action.as_str(), "reply" | "react" | "edit" | "delete") =>
        {
            return Ok(PathInvocation::Action {
                action: action.clone(),
                conversation: Some(conversation),
                message: Some(message_id.clone()),
            });
        }
        _ => {
            return Err(Error::invalid("invocation path names no executable action"));
        }
    };
    Ok(PathInvocation::Action {
        action,
        conversation: Some(conversation),
        message: None,
    })
}

#[cfg(any(target_os = "linux", test))]
fn decode_mountinfo(value: &str) -> String {
    value
        .replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

pub fn run_chatctl(args: ChatctlArgs) -> Result<()> {
    let words = args.argv.iter().map(String::as_str).collect::<Vec<_>>();
    match words.as_slice() {
        ["watch", ..] if actions::help_requested(&args.argv) => {
            print!(
                "usage: chatctl watch [--upstream]\n\nStream live events. --upstream shows upstream event summaries.\n"
            );
            return Ok(());
        }
        ["status", ..] if actions::help_requested(&args.argv) => {
            print!(
                "usage: chatctl status\n\nShow the connection state, account, and any pending operations.\n"
            );
            return Ok(());
        }
        [] | ["help" | "--help" | "-h"] => {
            print!(
                "usage: chatctl <status|watch>\n\n  status  Show connection and pending operations\n  watch   Stream live events\n\nUse chatctl <command> --help for details.\n"
            );
            return Ok(());
        }
        ["status"] | ["watch"] | ["watch", "--upstream"] => {}
        _ => {
            return Err(Error::invalid(
                "invalid chatctl arguments. See chatctl --help",
            ));
        }
    }

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(Error::Io)?;
    if words[0] == "watch" {
        return runtime.block_on(control::call_watch(&args.runtime_dir, words.len() == 2));
    }
    let request = control::Request {
        action: "status".to_owned(),
        ..control::Request::default()
    };
    let response = runtime.block_on(control::call(&args.runtime_dir, &request))?;
    if !response.ok {
        return Err(Error::invalid(response.stderr.trim_end()));
    }
    print!("{}", response.stdout);
    Ok(())
}

pub enum MountCredential {
    Bot(BotCredential),
    User(crate::api::session::SessionFile),
}

pub async fn run(config: Arc<Config>, credential: MountCredential) -> Result<()> {
    init_logging();
    let mountpoint = mount::check_mountpoint(&config.mountpoint, config.allow_stale)?;
    let runtime_dir =
        crate::fs::state::runtime_directory(&mountpoint, rustix::process::geteuid().as_raw());
    let mut sockets = RuntimeSockets::acquire(&runtime_dir)?;
    let api = match credential {
        MountCredential::Bot(credential) => credential.connect(Arc::clone(&config)).await?,
        MountCredential::User(file) => file.connect(Arc::clone(&config)).await?,
    };
    let snapshot = tokio::time::timeout(STARTUP_TIMEOUT, api.snapshot())
        .await
        .map_err(|_| {
            Error::unavailable(format!(
                "initial snapshot from {} timed out after {} seconds",
                config.server,
                STARTUP_TIMEOUT.as_secs()
            ))
        })??;
    if snapshot.account.id.is_empty() {
        return Err(Error::invalid(
            "snapshot is missing the authenticated account ID",
        ));
    }
    let snapshot = Arc::new(snapshot);
    let fs = ChatFs::new(config, api, &snapshot, mountpoint, runtime_dir)?;
    fs.install_snapshot(Arc::clone(&snapshot)).await;
    tracing::info!(
        rooms = snapshot.conversations.len(),
        username = %snapshot.username,
        "initial snapshot loaded"
    );

    let control_listener = sockets.bind(control::socket_path(fs.runtime_dir()))?;
    let event_listener = sockets.bind(control::event_socket_path(fs.runtime_dir()))?;

    tracing::info!(mountpoint = %fs.mountpoint().display(), server = %fs.config().server, "mounting");

    let control_task = tokio::spawn(control::serve(fs.clone(), control_listener));
    let events_task = tokio::spawn(control::serve_events(fs.clone(), event_listener));
    let (upstream_task, upstream_ready) = events::spawn(fs.clone());
    let ready = match tokio::time::timeout(STARTUP_TIMEOUT, upstream_ready).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(Error::unavailable(
            "event websocket task stopped before connecting",
        )),
        Err(_) => Err(Error::unavailable(
            "timed out waiting for the first event websocket snapshot",
        )),
    };
    if let Err(error) = ready {
        upstream_task.abort();
        control_task.abort();
        events_task.abort();
        return Err(error);
    }

    let refresh_task = spawn_refresh(fs.clone());

    let result = mount::run(fs.clone()).await;

    upstream_task.abort();
    refresh_task.abort();
    control_task.abort();
    events_task.abort();
    fs.inner.api.revoke_current_worker_best_effort().await;
    result
}

const USER_REFRESH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15 * 60);
const BOT_RENEW_CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5 * 60);

fn spawn_refresh(fs: ChatFs) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Some(browser) = &fs.inner.api.browser {
            let mut expires = browser.expires.subscribe();
            loop {
                let remaining = (*expires.borrow_and_update())
                    .saturating_sub(crate::api::types::unix_seconds());
                let wait = if remaining <= 10 * 60 {
                    std::time::Duration::from_secs(30)
                } else {
                    std::time::Duration::from_secs(remaining.saturating_sub(10 * 60))
                        .min(USER_REFRESH_INTERVAL)
                };
                tokio::select! {
                    () = browser.revoked.cancelled() => return,
                    _ = expires.changed() => continue,
                    () = tokio::time::sleep(wait) => {}
                }
                let mut saved = browser.saved.lock().await;
                let result = browser.file.refresh(&fs.inner.api, &mut saved).await;
                if matches!(result, Err(Error::Authentication)) {
                    browser.revoked.cancel();
                    return;
                }
                if let Err(error) = result {
                    tracing::debug!(%error, "background session refresh failed");
                }
            }
        } else if let Some(bot) = &fs.inner.api.bot {
            if !bot.has_issuer() {
                return;
            }
            let mut expires = bot.expires.subscribe();
            loop {
                let current_expiry = *expires.borrow_and_update();
                let wait = match current_expiry {
                    Some(expiry) => {
                        let remaining = expiry.saturating_sub(crate::api::types::unix_seconds());
                        if remaining <= crate::api::auth::RENEW_BEFORE_EXPIRY_SECS {
                            std::time::Duration::ZERO
                        } else {
                            std::time::Duration::from_secs(
                                remaining - crate::api::auth::RENEW_BEFORE_EXPIRY_SECS,
                            )
                            .min(BOT_RENEW_CHECK_INTERVAL)
                        }
                    }
                    None => BOT_RENEW_CHECK_INTERVAL,
                };
                if !wait.is_zero() {
                    tokio::select! {
                        () = bot.revoked.cancelled() => return,
                        _ = expires.changed() => continue,
                        () = tokio::time::sleep(wait) => {}
                    }
                }
                if bot.revoked.is_cancelled() {
                    return;
                }
                if let Err(error) = fs.inner.api.renew_bot_worker().await {
                    if matches!(error, Error::Authentication | Error::Forbidden(_)) {
                        tracing::error!(%error, "bot credential renewal rejected; ending mount");
                        return;
                    }
                    tracing::warn!(%error, "bot credential renewal failed; retrying shortly");
                    tokio::select! {
                        () = bot.revoked.cancelled() => return,
                        () = tokio::time::sleep(std::time::Duration::from_secs(30)) => {}
                    }
                }
            }
        }
    })
}

struct RuntimeSockets {
    _lock: std::fs::File,
    bound: Vec<PathBuf>,
}

impl RuntimeSockets {
    fn acquire(path: &Path) -> Result<Self> {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};

        match std::fs::DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(Error::Io(error)),
        }
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(path)?;
        if lock.metadata()?.uid() != rustix::process::geteuid().as_raw() {
            return Err(Error::permission(
                "runtime directory belongs to another user",
            ));
        }
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive).map_err(
            |error| {
                if error == rustix::io::Errno::WOULDBLOCK {
                    Error::conflict("another daemon owns the runtime directory for this mount")
                } else {
                    Error::Io(error.into())
                }
            },
        )?;
        lock.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        Ok(Self {
            _lock: lock,
            bound: Vec::new(),
        })
    }

    fn bind(&mut self, path: PathBuf) -> Result<UnixListener> {
        use std::os::unix::fs::PermissionsExt as _;
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(Error::Io(error)),
        }
        let listener = UnixListener::bind(&path)?;
        self.bound.push(path.clone());
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(listener)
    }
}

impl Drop for RuntimeSockets {
    fn drop(&mut self) {
        for path in &self.bound {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn init_logging() {
    use tracing_subscriber::EnvFilter;
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("chatfsd=info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn parses_room_and_message_actions() {
        let mount = Path::new("/mnt/chatfs");
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/engineering/send")).expect("send"),
            PathInvocation::Action {
                action: "send".to_owned(),
                conversation: Some("/engineering".to_owned()),
                message: None,
            }
        );
        assert_eq!(
            parse_invocation(
                mount,
                Path::new("/mnt/chatfs/engineering/messages/alice/8421/reply")
            )
            .expect("reply"),
            PathInvocation::Action {
                action: "reply".to_owned(),
                conversation: Some("/engineering".to_owned()),
                message: Some("8421".to_owned()),
            }
        );
    }

    #[test]
    fn parses_conversation_upload_launcher() {
        let mount = Path::new("/mnt/chatfs");
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/engineering/upload"))
                .expect("room upload"),
            PathInvocation::Action {
                action: "upload".to_owned(),
                conversation: Some("/engineering".to_owned()),
                message: None,
            }
        );
    }

    #[test]
    fn parses_conversation_reply_launchers() {
        let mount = Path::new("/mnt/chatfs");
        for conversation in ["/engineering", "/direct/alice"] {
            let path = PathBuf::from(format!("/mnt/chatfs{conversation}/reply"));
            assert_eq!(
                parse_invocation(mount, &path).expect("room reply"),
                PathInvocation::Action {
                    action: "room-reply".to_owned(),
                    conversation: Some(conversation.to_owned()),
                    message: None,
                }
            );
        }
    }

    #[test]
    fn parses_direct_chat_actions() {
        let mount = Path::new("/mnt/chatfs");
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/direct/alice/send")).expect("direct"),
            PathInvocation::Action {
                action: "send".to_owned(),
                conversation: Some("/direct/alice".to_owned()),
                message: None,
            }
        );
    }

    #[test]
    fn parses_room_and_direct_command_paths() {
        let mount = Path::new("/mnt/chatfs");
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/engineering/commands/room"))
                .expect("room command"),
            PathInvocation::Action {
                action: "native:room".to_owned(),
                conversation: Some("/engineering".to_owned()),
                message: None,
            }
        );
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/direct/alice/commands/whoami"))
                .expect("direct command"),
            PathInvocation::Action {
                action: "native:whoami".to_owned(),
                conversation: Some("/direct/alice".to_owned()),
                message: None,
            }
        );
    }

    #[test]
    fn parses_server_commands_and_chatctl() {
        let mount = Path::new("/mnt/chatfs");
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/server/commands/room"))
                .expect("command"),
            PathInvocation::Action {
                action: "native:room".to_owned(),
                conversation: None,
                message: None,
            }
        );
        assert_eq!(
            parse_invocation(mount, Path::new("/mnt/chatfs/chatctl")).expect("chatctl"),
            PathInvocation::Chatctl
        );
    }

    #[test]
    fn rejects_paths_outside_the_mount() {
        let mount = Path::new("/mnt/chatfs");
        assert!(parse_invocation(mount, Path::new("/mnt/other/send")).is_err());
        assert!(parse_invocation(mount, Path::new("/mnt/chatfs/engineering")).is_err());
    }

    #[test]
    fn decodes_mountinfo_octal_escapes() {
        assert_eq!(decode_mountinfo("/mnt/with\\040space"), "/mnt/with space");
        assert_eq!(decode_mountinfo("plain"), "plain");
    }
}
