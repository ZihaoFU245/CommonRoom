use std::sync::Arc;

use chatfs::api::{auth::BotCredential, session::SessionFile};
use chatfs::backend;
use chatfs::cli::{Cli, Command, LoginArgs, LoginCommand, SessionArgs};
use chatfs::config::Config;
use chatfs::error::{Error, Result};
use clap::Parser;

fn main() {
    let cli = Cli::parse();
    let (result, status) = match cli.command {
        Command::Login(args) => {
            let status = matches!(args.command, Some(LoginCommand::Status));
            (login(args), status)
        }
        Command::Logout(args) => (logout(args), false),
        Command::Mount(args) => (mount(args), false),
        Command::Invoke(args) => (backend::run_invoke(args), false),
        Command::Chatctl(args) => (backend::run_chatctl(args), false),
        Command::InvokePath(args) => (backend::run_invoke_path(args), false),
    };
    if let Err(error) = result {
        eprintln!("chatfsd: {error}");
        std::process::exit(if status && !matches!(error, Error::Authentication) {
            2
        } else {
            1
        });
    }
}

fn runtime() -> Result<tokio::runtime::Runtime> {
    Ok(tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("chatfsd")
        .build()?)
}

fn login(args: LoginArgs) -> Result<()> {
    let config = Arc::new(Config::for_server(args.session.server.as_deref())?);
    let file = SessionFile::new(&config, args.session.credentials_file)?;
    let runtime = runtime()?;
    match args.command {
        Some(LoginCommand::Status) => runtime.block_on(file.status(config)),
        None => runtime.block_on(file.login(config, args.non_interactive, args.keep_logged_in)),
    }
}

fn logout(args: SessionArgs) -> Result<()> {
    let config = Arc::new(Config::for_server(args.server.as_deref())?);
    let file = SessionFile::new(&config, args.credentials_file)?;
    runtime()?.block_on(file.logout(config))
}

fn mount(args: chatfs::cli::MountArgs) -> Result<()> {
    let config = Arc::new(Config::from_mount_spec(&args.spec, args.server.as_deref())?);
    let credential = match BotCredential::from_args(args.credentials, args.clear_workers)? {
        Some(credential) => backend::MountCredential::Bot(credential),
        None => backend::MountCredential::User(SessionFile::new(&config, args.credentials_file)?),
    };
    runtime()?.block_on(backend::run(config, credential))
}
