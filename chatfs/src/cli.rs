use std::path::PathBuf;

use clap::{Parser, Subcommand};

/// Mount CommonRoom as an agent-facing filesystem.
#[derive(Parser)]
#[command(name = "chatfsd", version, about, long_about = None)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Establish a saved user session or check its status.
    Login(LoginArgs),
    /// Revoke and remove the saved user session.
    Logout(SessionArgs),
    /// Mount the filesystem and run the daemon in the foreground.
    Mount(MountArgs),
    /// Internal: forward one mounted-file action to the running daemon.
    #[command(name = "__invoke", hide = true)]
    Invoke(InvokeArgs),
    /// Internal: inspect or control a running mount.
    #[command(name = "__chatctl", hide = true)]
    Chatctl(ChatctlArgs),
    /// Run one mounted command by path, resolving the daemon from the mount.
    #[command(name = "invoke")]
    InvokePath(InvokePathArgs),
}

#[derive(clap::Args)]
#[group(skip)]
pub struct MountArgs {
    /// Mount specification: [SERVER=][INSTANCE:]MOUNTPOINT[,options].
    ///
    /// Options: `ro`, `rw`, `allow_other`, `allow_root`, `stale=ok`
    /// (or `allow_stale`), `cache_size=SIZE`, `instance=NAME`, `foreground`.
    /// Add `library` to request account-wide library management for a new bot worker.
    pub spec: String,
    /// CommonRoom server URL (default: http://127.0.0.1:3000).
    #[arg(long)]
    pub server: Option<String>,
    /// Saved user session file (env: COMMONROOM_CREDENTIALS_FILE).
    #[arg(long)]
    pub credentials_file: Option<PathBuf>,
    /// Revoke all workers for the bot before issuing a replacement. Requires an issuer token.
    #[arg(long)]
    pub clear_workers: bool,
    #[command(flatten)]
    pub credentials: CredentialArgs,
}

#[derive(clap::Args)]
pub struct LoginArgs {
    #[command(flatten)]
    pub session: SessionArgs,
    /// Reuse an existing session without prompting for missing credentials.
    #[arg(long)]
    pub non_interactive: bool,
    /// Enable CommonRoom's remembered session renewal.
    #[arg(long)]
    pub keep_logged_in: bool,
    #[command(subcommand)]
    pub command: Option<LoginCommand>,
}

#[derive(Subcommand)]
pub enum LoginCommand {
    /// Verify the saved session with CommonRoom.
    Status,
}

#[derive(clap::Args)]
pub struct SessionArgs {
    /// CommonRoom server URL (env: COMMONROOM_SERVER).
    #[arg(long, global = true)]
    pub server: Option<String>,
    /// Saved user session file (env: COMMONROOM_CREDENTIALS_FILE).
    #[arg(long, global = true)]
    pub credentials_file: Option<PathBuf>,
}

#[derive(clap::Args)]
#[group(id = "credential", multiple = false)]
pub struct CredentialArgs {
    /// Exchange this issuer token for a worker (env: COMMONROOM_ISSUER_TOKEN).
    #[arg(long)]
    pub issuer_token: Option<String>,
    /// Use this worker token directly (env: COMMONROOM_WORKER_TOKEN).
    #[arg(long)]
    pub worker_token: Option<String>,
    /// Exchange the issuer token in PATH for a worker.
    #[arg(long, value_name = "PATH")]
    pub issuer_token_file: Option<PathBuf>,
    /// Use the worker token in PATH directly.
    #[arg(long, value_name = "PATH")]
    pub worker_token_file: Option<PathBuf>,
    /// Read and close an inherited issuer token descriptor.
    #[arg(long, value_name = "N", value_parser = clap::value_parser!(i32).range(0..))]
    pub issuer_token_fd: Option<i32>,
    /// Read and close an inherited worker token descriptor.
    #[arg(long, value_name = "N", value_parser = clap::value_parser!(i32).range(0..))]
    pub worker_token_fd: Option<i32>,
}

#[derive(Debug, clap::Args)]
pub struct InvokeArgs {
    #[arg(long)]
    pub runtime_dir: PathBuf,
    #[arg(long)]
    pub action: String,
    #[arg(long)]
    pub conversation: Option<String>,
    #[arg(long)]
    pub message: Option<String>,
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub argv: Vec<String>,
}

#[derive(Debug, clap::Args)]
pub struct InvokePathArgs {
    /// Runtime directory, normally discovered from the mounted filesystem.
    #[arg(long)]
    pub runtime_dir: Option<PathBuf>,
    /// Path of the mounted action or chatctl executable.
    pub path: PathBuf,
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub argv: Vec<String>,
}

#[derive(Debug, clap::Args)]
pub struct ChatctlArgs {
    #[arg(long)]
    pub runtime_dir: PathBuf,
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    pub argv: Vec<String>,
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;
    use clap::CommandFactory as _;

    #[test]
    fn login_and_status_accept_a_server_url() {
        let server = "https://chat.example/chat/";
        let login =
            Cli::try_parse_from(["chatfsd", "login", "--server", server]).expect("parse login");
        let status = Cli::try_parse_from(["chatfsd", "login", "status", "--server", server])
            .expect("parse status");
        for (cli, is_status) in [(login, false), (status, true)] {
            let Command::Login(args) = cli.command else {
                panic!("expected login");
            };
            assert_eq!(args.session.server.as_deref(), Some(server));
            assert_eq!(
                matches!(args.command, Some(LoginCommand::Status)),
                is_status
            );
        }
    }

    #[test]
    fn mount_help_lists_supported_options() {
        let mut out = Vec::new();
        Cli::command()
            .find_subcommand_mut("mount")
            .expect("mount command")
            .write_long_help(&mut out)
            .expect("render help");
        let text = String::from_utf8(out).expect("utf8 help");
        for option in [
            "ro",
            "rw",
            "allow_other",
            "allow_root",
            "stale=ok",
            "allow_stale",
            "cache_size",
            "instance",
            "foreground",
            "library",
        ] {
            assert!(
                text.contains(option),
                "missing {option} in mount help:\n{text}"
            );
        }
    }

    #[test]
    fn parses_plain_mount_spec() {
        let cli = Cli::try_parse_from(["chatfsd", "mount", "/tmp/chatfs"]).expect("parse");
        match cli.command {
            Command::Mount(args) => {
                assert_eq!(args.spec, "/tmp/chatfs");
                assert!(args.server.is_none());
                assert!(args.credentials.worker_token_file.is_none());
            }
            _ => panic!("expected mount"),
        }
    }

    #[test]
    fn accepts_one_explicit_credential_source() {
        let cli = Cli::try_parse_from([
            "chatfsd",
            "mount",
            "/tmp/chatfs",
            "--issuer-token-file",
            "/tmp/issuer",
        ])
        .expect("parse");
        let Command::Mount(args) = cli.command else {
            panic!("expected mount");
        };
        assert_eq!(
            args.credentials.issuer_token_file,
            Some(PathBuf::from("/tmp/issuer"))
        );
        assert!(
            Cli::try_parse_from([
                "chatfsd",
                "mount",
                "/tmp/chatfs",
                "--issuer-token",
                "issuer",
                "--worker-token-fd",
                "3",
            ])
            .is_err()
        );
    }

    #[test]
    fn clear_workers_rejects_worker_file_before_opening_it() {
        let cli = Cli::try_parse_from([
            "chatfsd",
            "mount",
            "/tmp/chatfs",
            "--worker-token-file",
            "/missing",
            "--clear-workers",
        ])
        .expect("parse");
        let Command::Mount(args) = cli.command else {
            panic!("expected mount");
        };
        let result =
            crate::api::auth::BotCredential::from_args(args.credentials, args.clear_workers);
        assert!(
            matches!(result, Err(error) if error.to_string().contains("requires an issuer token"))
        );
    }

    #[test]
    fn forwards_mounted_help_and_literal_arguments() {
        let parse = |arguments: &[&str]| {
            let cli = Cli::try_parse_from(
                [
                    "chatfsd",
                    "invoke",
                    "/tmp/chatfs/lobby/messages/alice/id/reply",
                    "--",
                ]
                .into_iter()
                .chain(arguments.iter().copied()),
            )
            .expect("parse");
            let Command::InvokePath(args) = cli.command else {
                panic!("expected invoke");
            };
            args.argv
        };
        assert_eq!(parse(&["--help"]), ["--help"]);
        assert_eq!(parse(&["--", "--help"]), ["--", "--help"]);
        assert_eq!(parse(&["Looks good"]), ["Looks good"]);
    }

    #[test]
    fn parses_action_arguments_after_separator() {
        let cli = Cli::try_parse_from([
            "chatfsd",
            "__invoke",
            "--runtime-dir",
            "/run/chatfs",
            "--action",
            "room-send",
            "--conversation",
            "lobby",
            "--",
            "--attach",
            "/tmp/a.txt",
            "hello",
        ])
        .expect("parse");
        match cli.command {
            Command::Invoke(args) => {
                assert_eq!(args.action, "room-send");
                assert_eq!(args.conversation.as_deref(), Some("lobby"));
                assert_eq!(args.argv, ["--attach", "/tmp/a.txt", "hello"]);
            }
            _ => panic!("expected invoke"),
        }
    }
}
