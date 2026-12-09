use std::sync::Arc;

use chatfs::api::auth::BotCredential;
use chatfs::backend;
use chatfs::cli::{Cli, Command};
use chatfs::config::Config;
use clap::Parser;

fn main() {
    let cli = Cli::parse();
    let result = match cli.command {
        Command::Mount(args) => mount(args),
        Command::Invoke(args) => backend::run_invoke(args),
        Command::Chatctl(args) => backend::run_chatctl(args),
        Command::InvokePath(args) => backend::run_invoke_path(args),
    };
    if let Err(error) = result {
        eprintln!("chatfsd: {error}");
        std::process::exit(1);
    }
}

fn mount(args: chatfs::cli::MountArgs) -> chatfs::error::Result<()> {
    let config = Arc::new(Config::from_mount_spec(&args.spec, args.server.as_deref())?);
    let credential = BotCredential::from_args(args.credentials, args.clear_workers)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_name("chatfsd")
        .build()
        .map_err(chatfs::error::Error::Io)?;
    runtime.block_on(backend::run(config, credential))
}
