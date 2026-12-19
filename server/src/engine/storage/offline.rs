//! Offline commands reuse engine metadata validation without opening a live engine.
use super::*;
pub(crate) use database::TransferReport;

pub(crate) fn transfer_sqlite(
    source: &Path,
    destination: &str,
) -> Result<TransferReport, EngineError> {
    database::transfer_sqlite(source, destination, validate_metadata).map_err(EngineError::from)
}

pub(crate) fn require_current_schema(
    path: &Path,
    postgres_url: Option<&str>,
) -> Result<(), EngineError> {
    database::require_current_schema(path, postgres_url).map_err(EngineError::from)
}

pub(crate) fn check_database(path: &Path, postgres_url: Option<&str>) -> Result<(), EngineError> {
    database::check_database(path, postgres_url, validate_metadata).map_err(EngineError::from)
}

pub(crate) fn export_sqlite(source: &Path, destination: &Path) -> Result<(), EngineError> {
    database::export_sqlite(source, destination, validate_metadata).map_err(EngineError::from)
}

fn validate_metadata(db: &Connection) -> database::Result<()> {
    StoredMetadata::load(db).map_err(|_| {
        database::Error::InvalidData("Invalid stored metadata, policy, or read cursor data.".into())
    })?;
    Ok(())
}
