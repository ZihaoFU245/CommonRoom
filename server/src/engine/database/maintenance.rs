//! Existing-database inspection without bootstrap or application writes.
use super::{Connection, Error, Result, SqliteAccess};
use std::path::Path;

pub(crate) fn lock_database_file(path: &Path) -> Result<Option<std::fs::File>> {
    if path == Path::new(":memory:") {
        return Ok(None);
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.with_extension("lock"))?;
    file.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => Error::Conflict(
            "Another server or maintenance command is already using this data folder.",
        ),
        std::fs::TryLockError::Error(error) => Error::from(error),
    })?;
    Ok(Some(file))
}

pub(super) fn open_existing_sqlite(path: &Path) -> Result<Connection> {
    let path = std::path::absolute(path)?;
    if !path.is_file() {
        return Err(Error::InvalidData(format!(
            "No SQLite database at {}.",
            path.display()
        )));
    }
    Connection::open_with_access(path, SqliteAccess::ReadOnly)
}

fn open_read_only(path: &Path, postgres_url: Option<&str>) -> Result<Connection> {
    match postgres_url {
        Some(url) => Connection::postgres(url, true),
        None => open_existing_sqlite(path),
    }
}

pub(crate) fn require_current_schema(path: &Path, postgres_url: Option<&str>) -> Result<()> {
    let connection = open_read_only(path, postgres_url)?;
    connection.unchecked_transaction()?.require_current_schema()
}

pub(crate) fn check_database(
    path: &Path,
    postgres_url: Option<&str>,
    validate_metadata: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    let connection = open_read_only(path, postgres_url)?;
    let _lock = lock_database_file(path)?;
    if connection.is_postgres() {
        connection.acquire_postgres_owner()?;
        connection.execute_batch("SET statement_timeout=0;")?;
    }
    let snapshot = connection.unchecked_transaction()?;
    validate_snapshot(&snapshot, validate_metadata)?;
    check_retention(&snapshot)?;
    check_cursors(&snapshot)?;
    check_messages(&snapshot)?;
    drop(snapshot);
    if connection.is_postgres() {
        connection.release_postgres_owner()?;
    }
    Ok(())
}

pub(crate) fn export_sqlite(
    source: &Path,
    destination: &Path,
    validate_metadata: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    let source = std::path::absolute(source)?;
    if !source.is_file() {
        return Err(Error::InvalidData(format!(
            "No SQLite database at {}.",
            source.display()
        )));
    }
    let _lock = lock_database_file(&source)?;
    let connection = Connection::open_with_access(&source, SqliteAccess::ReadOnly)?;
    let snapshot = connection.unchecked_transaction()?;
    validate_snapshot(&snapshot, validate_metadata)?;
    drop(snapshot);
    connection.vacuum_into(destination)
}

pub(super) fn validate_snapshot(
    db: &Connection,
    validate_metadata: impl FnOnce(&Connection) -> Result<()>,
) -> Result<()> {
    db.require_current_schema()?;
    if !db.is_postgres() {
        // Only "ok" is valid. Every other first row describes corruption.
        let integrity: String = db.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
        let foreign_keys: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
            [],
            |row| row.get(0),
        )?;
        if integrity != "ok" || foreign_keys {
            return Err(Error::InvalidData(
                "SQLite integrity or foreign-key validation failed.".into(),
            ));
        }
    }
    validate_metadata(db)?;
    validate_sequence(db)
}

pub(super) fn validate_sequence(db: &Connection) -> Result<()> {
    let valid: bool = db.query_row(
        "SELECT coalesce((SELECT sequence FROM counters WHERE id=1) >= coalesce(max(sequence),0)
                         AND coalesce(min(sequence),1)>0,false) FROM messages",
        [],
        |row| row.get(0),
    )?;
    if !valid {
        return Err(Error::InvalidData(
            "Invalid global message sequence.".into(),
        ));
    }
    Ok(())
}

fn check_retention(db: &Connection) -> Result<()> {
    let mismatch: bool = db.query_row(
        "WITH actual AS (
            SELECT conversation,count(*) AS count,min(sequence) AS oldest
            FROM messages GROUP BY conversation
        )
        SELECT EXISTS(
            SELECT 1 FROM actual a LEFT JOIN retention r ON r.conversation=a.conversation
            WHERE r.conversation IS NULL OR r.count<>a.count OR r.oldest IS NULL OR r.oldest<>a.oldest
            UNION ALL
            SELECT 1 FROM retention r LEFT JOIN actual a ON a.conversation=r.conversation
            WHERE a.conversation IS NULL
        )",
        [],
        |row| row.get(0),
    )?;
    if mismatch {
        return Err(Error::InvalidData(
            "Retention summaries disagree with stored messages.".into(),
        ));
    }
    Ok(())
}

fn check_cursors(db: &Connection) -> Result<()> {
    let invalid: bool = db.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM read_positions p
            LEFT JOIN entities a ON a.kind='account' AND a.key=p.username
            LEFT JOIN entities room ON room.kind='room' AND room.key=substr(p.conversation,6)
                                   AND substr(p.conversation,1,5)='room:'
            LEFT JOIN entities dm ON dm.kind='private' AND dm.key=substr(p.conversation,4)
                                 AND substr(p.conversation,1,3)='dm:'
            WHERE a.key IS NULL OR (room.key IS NULL AND dm.key IS NULL) OR p.sequence<0
               OR p.sequence>(SELECT sequence FROM counters WHERE id=1)
        )",
        [],
        |row| row.get(0),
    )?;
    if invalid {
        return Err(Error::InvalidData(
            "A read cursor has an invalid account, conversation, or sequence.".into(),
        ));
    }
    Ok(())
}

fn check_messages(db: &Connection) -> Result<()> {
    db.visit_rows("SELECT sequence,json FROM messages", |row| {
        let sequence: u64 = row.get(0)?;
        let raw: String = row.get(1)?;
        let message = super::history::decode_message(&raw)
            .map_err(|_| Error::InvalidData("A retained message has invalid JSON.".into()))?;
        if message.sequence != sequence {
            return Err(Error::InvalidData(
                "A retained message has inconsistent sequence data.".into(),
            ));
        }
        Ok(())
    })
}
