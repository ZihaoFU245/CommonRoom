//! Offline CLI commands. None initialize the server or normalize configuration.
use crate::{
    config::{Config, DatabaseBackend},
    engine,
};
use std::path::Path;

pub(crate) fn postgres_url() -> Result<String, String> {
    std::env::var("CHAT_DATABASE_URL")
        .ok()
        .filter(|url| !url.trim().is_empty())
        .ok_or_else(|| "PostgreSQL requires CHAT_DATABASE_URL.".into())
}

pub(crate) fn inspect(folder: &Path, check: bool) -> Result<(), String> {
    if !folder.is_dir() {
        return Err(format!("Data folder {} does not exist.", folder.display()));
    }
    let backend = Config::read_database(folder)?.backend;
    let url = (backend == DatabaseBackend::Postgres)
        .then(postgres_url)
        .transpose()?;
    let path = folder.join("chat.sqlite");
    if check {
        engine::check_database(&path, url.as_deref())?;
        println!("Database integrity check passed.");
    } else {
        engine::require_current_schema(&path, url.as_deref())?;
        println!("Database schema is current. No migrations to apply.");
    }
    Ok(())
}

pub(crate) fn transfer(source: &Path) -> Result<(), String> {
    let destination = postgres_url()?;
    let report = engine::transfer_sqlite(source, &destination)?;
    for (table, rows) in report.rows {
        println!("{table}: {rows} verified rows");
    }
    println!("Transfer committed. SQLite source preserved.");
    println!(
        "Set database.backend=postgres in config.json and start chatd with CHAT_DATABASE_URL."
    );
    Ok(())
}
