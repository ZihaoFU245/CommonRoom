use crate::config::StartupOverrides;
use std::{ffi::OsString, path::PathBuf};

const HELP: &str = "Usage: chatd [serve] [OPTIONS]
       chatd migrate [--data-dir DIR] [--config FILE]
       chatd check [--data-dir DIR] [--config FILE]
       chatd export [--data-dir DIR] [--config FILE] [DIRECTORY]
       chatd transfer --source FILE

Commands:
  serve                       Start the server (default)
  migrate                     Apply pending database schema migrations
  check                       Check database integrity offline
  export                      Export an offline backup into a data directory
  transfer                    Copy SQLite v22 into an empty PostgreSQL schema

Server options:
  --data-dir DIR              Data/database directory (CHAT_DATA, defaults to data)
  --config FILE               Configuration file (CHAT_CONFIG, defaults to <data-dir>/config.json)
  --bind ADDRESS              Listen address (CHAT_BIND)
  --origin URL                Browser origin (CHAT_ORIGIN)
  --base-url PATH             URL prefix (CHAT_BASE_URL)
  --trust IP                  Trusted proxy address (CHAT_TRUST)
  --production                Enable production mode (CHAT_PRODUCTION=1)
  --direct-bot-http 0|1       Allow direct bot HTTP (CHAT_DIRECT_BOT_HTTP)
  -h, --help                  Show help
  -V, --version               Show the server version

PostgreSQL connections use CHAT_DATABASE_URL. See each command's --help.";

pub(crate) struct StoragePaths {
    pub(crate) data_dir: PathBuf,
    pub(crate) config_path: PathBuf,
}

pub(crate) enum Command {
    Serve(StoragePaths, StartupOverrides),
    Migrate(StoragePaths),
    Check(StoragePaths),
    Export(StoragePaths, Option<PathBuf>),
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
        Some("export") => "export",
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
            "Usage: chatd migrate [--data-dir DIR] [--config FILE]\nValidates the current schema. No schema migrations are pending for SQLite v22 or PostgreSQL v1."
        }
        "check" => {
            "Usage: chatd check [--data-dir DIR] [--config FILE]\nChecks an existing database offline. Stop the server first."
        }
        "export" => {
            "Usage: chatd export [--data-dir DIR] [--config FILE] [DIRECTORY]\nExports config.json and a compacted chat.sqlite into a self-contained data directory. Stop the server first."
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
    let mut config_path = None;
    let mut export_dir = None;
    let mut source = None;
    while let Some(argument) = args.next() {
        let Some(flag_text) = argument.to_str() else {
            if mode == "export" {
                set(&mut export_dir, PathBuf::from(argument), "export directory")?;
                continue;
            }
            return Err("Expected a UTF-8 option name.".into());
        };
        if mode == "export" && !flag_text.starts_with('-') {
            set(&mut export_dir, PathBuf::from(argument), "export directory")?;
            continue;
        }
        let (flag, inline) = flag_text
            .split_once('=')
            .map_or((flag_text, None), |(key, value)| (key, Some(value)));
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
            ("" | "serve" | "check" | "migrate" | "export", "--data-dir") => {
                set(&mut data_dir, value()?.into(), flag)?
            }
            ("" | "serve" | "check" | "migrate" | "export", "--config") => {
                set(&mut config_path, value()?.into(), flag)?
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
    let config_path =
        match config_path.or_else(|| std::env::var_os("CHAT_CONFIG").map(PathBuf::from)) {
            Some(path) if path.as_os_str().is_empty() => {
                return Err("The configuration path cannot be empty.".into());
            }
            Some(path) => path,
            None => data_dir.join("config.json"),
        };
    let paths = StoragePaths {
        data_dir,
        config_path,
    };
    Ok(match mode {
        "migrate" => Command::Migrate(paths),
        "check" => Command::Check(paths),
        "export" => Command::Export(paths, export_dir),
        _ => Command::Serve(paths, overrides),
    })
}

fn set<T>(slot: &mut Option<T>, value: T, flag: &str) -> Result<(), String> {
    if slot.replace(value).is_some() {
        return Err(format!("{flag} may only be specified once."));
    }
    Ok(())
}
