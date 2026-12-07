use crate::config::StartupOverrides;
use std::{ffi::OsString, path::PathBuf};

const HELP: &str = "Usage: chatd [serve] [OPTIONS]
       chatd migrate [--data-dir DIR]
       chatd check [--data-dir DIR]
       chatd transfer --source FILE

Commands:
  serve                       Start the server (default)
  migrate                     Apply pending database schema migrations
  check                       Check database integrity offline
  transfer                    Copy SQLite v22 into an empty PostgreSQL schema

Server options:
  --data-dir DIR              Data directory (CHAT_DATA, defaults to data)
  --bind ADDRESS              Listen address (CHAT_BIND)
  --origin URL                Browser origin (CHAT_ORIGIN)
  --base-url PATH             URL prefix (CHAT_BASE_URL)
  --trust IP                  Trusted proxy address (CHAT_TRUST)
  --production                Enable production mode (CHAT_PRODUCTION=1)
  --direct-bot-http 0|1       Allow direct bot HTTP (CHAT_DIRECT_BOT_HTTP)
  -h, --help                  Show help
  -V, --version               Show the server version

PostgreSQL connections use CHAT_DATABASE_URL. See each command's --help.";

pub(crate) enum Command {
    Serve(PathBuf, StartupOverrides),
    Migrate(PathBuf),
    Check(PathBuf),
    Transfer(PathBuf),
    Help(&'static str),
    Version,
    Reference,
    SetupLocalS3,
}

pub(crate) fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Command, String> {
    let mut args = args.into_iter().peekable();
    let mode = match args.peek().and_then(|arg| arg.to_str()) {
        Some("serve") => "serve",
        Some("migrate") => "migrate",
        Some("check") => "check",
        Some("transfer") => "transfer",
        Some("--version" | "-V") => "version",
        Some("--command-reference") => "reference",
        Some("--setup-local-s3") => "s3",
        _ => "",
    };
    if !mode.is_empty() {
        args.next();
    }
    let usage = match mode {
        "migrate" => {
            "Usage: chatd migrate [--data-dir DIR]\nValidates the current schema. No schema migrations are pending for SQLite v22 or PostgreSQL v1."
        }
        "check" => {
            "Usage: chatd check [--data-dir DIR]\nChecks an existing database offline. Stop the server first."
        }
        "transfer" => {
            "Usage: chatd transfer --source FILE\nCopies an offline SQLite v22 database into the empty PostgreSQL schema selected by CHAT_DATABASE_URL."
        }
        _ => HELP,
    };
    match mode {
        "version" | "reference" | "s3" if args.peek().is_some() => {
            return Err("Unexpected additional arguments. See chatd --help.".into());
        }
        "version" => return Ok(Command::Version),
        "reference" => return Ok(Command::Reference),
        "s3" => return Ok(Command::SetupLocalS3),
        _ => {}
    }
    if args
        .peek()
        .is_some_and(|arg| arg == "--help" || arg == "-h")
    {
        args.next();
        if args.peek().is_some() {
            return Err(format!("Unexpected arguments after --help.\n{usage}"));
        }
        return Ok(Command::Help(usage));
    }

    let mut overrides = StartupOverrides::default();
    let mut data_dir = None;
    let mut source = None;
    while let Some(argument) = args.next() {
        let argument = argument.to_str().ok_or("Expected a UTF-8 option name.")?;
        let (flag, inline) = argument
            .split_once('=')
            .map_or((argument, None), |(key, value)| (key, Some(value)));
        let mut value = || {
            inline
                .map(OsString::from)
                .or_else(|| args.next_if(|next| !next.to_string_lossy().starts_with('-')))
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("{flag} requires a value."))
        };
        let mut string = || {
            value()?
                .into_string()
                .map_err(|_| format!("{flag} requires a UTF-8 value."))
        };
        match (mode, flag) {
            ("transfer", "--source") => set(&mut source, value()?.into(), flag)?,
            ("" | "serve" | "check" | "migrate", "--data-dir") => {
                set(&mut data_dir, value()?.into(), flag)?
            }
            ("" | "serve", "--bind") => set(&mut overrides.bind, string()?, flag)?,
            ("" | "serve", "--origin") => set(&mut overrides.origin, string()?, flag)?,
            ("" | "serve", "--base-url") => set(&mut overrides.base_url, string()?, flag)?,
            ("" | "serve", "--trust") => set(&mut overrides.trust, string()?, flag)?,
            ("" | "serve", "--direct-bot-http") => {
                set(&mut overrides.direct_bot_http, string()?, flag)?
            }
            ("" | "serve", "--production") if inline.is_none() && !overrides.production => {
                overrides.production = true;
            }
            _ => return Err(format!("Unexpected argument.\n{usage}")),
        }
    }

    if mode == "transfer" {
        return source
            .map(Command::Transfer)
            .ok_or_else(|| format!("Missing --source.\n{usage}"));
    }
    let data_dir = data_dir
        .or_else(|| std::env::var_os("CHAT_DATA").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("data"));
    if data_dir.as_os_str().is_empty() {
        return Err("The data directory cannot be empty.".into());
    }
    Ok(match mode {
        "migrate" => Command::Migrate(data_dir),
        "check" => Command::Check(data_dir),
        _ => Command::Serve(data_dir, overrides),
    })
}

fn set<T>(slot: &mut Option<T>, value: T, flag: &str) -> Result<(), String> {
    if slot.replace(value).is_some() {
        return Err(format!("{flag} may only be specified once."));
    }
    Ok(())
}
