//! Offline SQLite schema migration and SQLite-to-PostgreSQL transfer.
use super::*;
pub(crate) use database::MigrationReport;

impl Engine {
    pub(crate) fn migrate_sqlite(
        source: &Path,
        destination: &str,
    ) -> Result<MigrationReport, EngineError> {
        database::transfer_sqlite(source, destination, |db| {
            validate_metadata(db)
                .map_err(|error| database::Error::InvalidData(error.message().into()))
        })
        .map_err(EngineError::from)
    }
}

pub(crate) fn migrate_sqlite_schema(
    data: &Path,
) -> Result<database::SqliteMigrationReport, EngineError> {
    let path = data.join("chat.sqlite");
    if !path.is_file() {
        return Err(EngineError::Invalid(format!(
            "No SQLite database at {}.",
            path.display()
        )));
    }
    let _lock = super::bootstrap::folder_lock(&path)?;
    let connection = database::Connection::open(&path).map_err(EngineError::from)?;
    connection.migrate_sqlite().map_err(EngineError::from)
}

fn validate_metadata(db: &Connection) -> Result<(), EngineError> {
    let data = load_data(db)?;
    crate::bots::models::validate(&data).map_err(EngineError::unavailable)?;
    authorization::CompiledPolicy::compile(&data).map_err(EngineError::unavailable)?;
    load_read_positions(db)?;
    Ok(())
}
