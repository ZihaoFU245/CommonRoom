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

fn validate_metadata(db: &Connection) -> database::Result<()> {
    let data = load_data(db)
        .map_err(|_| database::Error::InvalidData("Invalid stored metadata.".into()))?;
    crate::bots::models::validate(&data)
        .map_err(|_| database::Error::InvalidData("Invalid bot credential metadata.".into()))?;
    authorization::CompiledPolicy::compile(&data)
        .map_err(|_| database::Error::InvalidData("Invalid authorization policy.".into()))?;
    load_read_positions(db)
        .map_err(|_| database::Error::InvalidData("Invalid read cursor data.".into()))?;
    Ok(())
}
