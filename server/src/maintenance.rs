//! Offline SQLite maintenance commands. These run before the server takes its
//! live database ownership and never expose a request-path operation.
use crate::config::{Config, DatabaseBackend};
use crate::engine::{self, EngineError};
use std::fmt;
use std::path::PathBuf;

pub(crate) struct CliError(String);

impl fmt::Display for CliError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl fmt::Debug for CliError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for CliError {}

impl From<String> for CliError {
    fn from(message: String) -> Self {
        Self(message)
    }
}

impl From<&str> for CliError {
    fn from(message: &str) -> Self {
        Self(message.into())
    }
}

impl From<EngineError> for CliError {
    fn from(error: EngineError) -> Self {
        Self(error.to_string())
    }
}

const MIGRATE_USAGE: &str = "Usage: chat migrate [DATA_FOLDER]\n\
     \n\
     Applies supported offline SQLite schema migrations. DATA_FOLDER defaults to\n\
     CHAT_DATA, then data/. Stop chatd first; the command takes the same folder lock.\n";

pub(crate) fn migrate(args: impl Iterator<Item = std::ffi::OsString>) -> Result<(), CliError> {
    let mut folder = None;
    for argument in args {
        if argument == "--help" || argument == "-h" {
            print!("{MIGRATE_USAGE}");
            return Ok(());
        }
        if argument.to_string_lossy().starts_with('-') {
            return Err(CliError(format!(
                "Unexpected migrate option: {}\n{MIGRATE_USAGE}",
                argument.to_string_lossy()
            )));
        }
        if folder.replace(PathBuf::from(argument)).is_some() {
            return Err(CliError(format!(
                "Expected one data folder.\n{MIGRATE_USAGE}"
            )));
        }
    }
    let folder = folder
        .or_else(|| std::env::var_os("CHAT_DATA").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("data"));
    if !folder.is_dir() {
        return Err(CliError(format!(
            "Data folder {} does not exist.",
            folder.display()
        )));
    }
    let database = Config::read_database(&folder).map_err(CliError)?;
    if database.backend != DatabaseBackend::Sqlite {
        return Err(CliError(
            "chat migrate only supports SQLite data folders.".into(),
        ));
    }
    let report = engine::migrate_sqlite_schema(&folder)?;
    if report.already_current {
        println!(
            "SQLite schema v{} is current; integrity and conversation index verified.",
            report.to
        );
        return Ok(());
    }
    println!("SQLite schema v{} -> v{}", report.from, report.to);
    println!(
        "repaired {} private conversation key(s)",
        report.private_keys_repaired
    );
    println!(
        "removed {} duplicate entity row(s)",
        report.duplicate_entities_removed
    );
    println!("merged {} read cursor(s)", report.cursors_merged);
    println!("installed and verified the unique conversation index");
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::engine::Engine;

    #[test]
    fn migrate_requires_an_existing_folder() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("missing");
        let error = migrate(std::iter::once(missing.into_os_string())).unwrap_err();
        assert!(error.to_string().contains("does not exist"), "{error}");
    }

    #[test]
    fn migrate_rejects_a_postgres_selection() {
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join("config.json"),
            r#"{"database":{"backend":"postgres"}}"#,
        )
        .unwrap();
        let error = migrate(std::iter::once(directory.path().into())).unwrap_err();
        assert!(error.to_string().contains("SQLite"), "{error}");
    }

    #[test]
    fn migrate_is_a_noop_on_the_current_schema() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("chat.sqlite");
        {
            let mut engine = Engine::open(&path).unwrap();
            engine
                .provision("alice", "hash".into(), true, false)
                .unwrap();
        }
        migrate(std::iter::once(directory.path().into())).unwrap();
        let engine = Engine::open(&path).unwrap();
        assert!(engine.data.users.contains_key("alice"));
    }
}
