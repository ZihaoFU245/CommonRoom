//! SQLite schema validation happens before persistent journal settings change.
use super::super::{Error, Result, SQLITE_SCHEMA_VERSION, message::number};
use sqlx::{Connection as _, Executor as _, SqliteConnection};

pub(super) const CONVERSATION_INDEX_SQL: &str = "CREATE UNIQUE INDEX entities_id ON entities(json_extract(json,'$.id')) WHERE kind IN ('room','private')";

pub(super) async fn verify_conversation_index(db: &mut SqliteConnection) -> Result<()> {
    let definition: Option<String> = sqlx::query_scalar(
        "SELECT sql FROM sqlite_schema WHERE type='index' AND tbl_name='entities' AND name='entities_id'",
    )
    .fetch_optional(db)
    .await?;
    if definition.as_deref().is_some_and(|sql| {
        sql.split_ascii_whitespace()
            .eq(CONVERSATION_INDEX_SQL.split_ascii_whitespace())
    }) {
        return Ok(());
    }
    Err(Error::InvalidRequest(
        "SQLite schema v22 has a missing or invalid entities_id index; restore a verified backup.",
    ))
}

pub(in crate::engine::database) async fn initialize(
    db: &mut SqliteConnection,
    state: &str,
    sequence: u64,
) -> Result<()> {
    let mut version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await?;
    if version == 21 {
        let report = super::migrate::migrate(db).await?;
        tracing::info!(
            from = report.from,
            to = report.to,
            private_keys_repaired = report.private_keys_repaired,
            duplicate_entities_removed = report.duplicate_entities_removed,
            cursors_merged = report.cursors_merged,
            "Upgraded SQLite schema during startup."
        );
        version = i64::from(report.to);
    }
    if version != 0 && version != i64::from(SQLITE_SCHEMA_VERSION) {
        return Err(Error::InvalidRequest(
            "Unsupported SQLite schema; existing databases must be v21 or v22.",
        ));
    }
    if version == 0 {
        let existing: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%')")
            .fetch_one(&mut *db).await?;
        if existing {
            return Err(Error::InvalidRequest(
                "Unversioned existing databases are not supported.",
            ));
        }
    } else {
        verify_conversation_index(db).await?;
    }
    (&mut *db)
        .execute("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
        .await?;
    if version == 0 {
        let mut tx = db.begin().await?;
        (&mut *tx).execute(include_str!("schema.sql")).await?;
        (&mut *tx).execute(CONVERSATION_INDEX_SQL).await?;
        (&mut *tx).execute(include_str!("library.sql")).await?;
        (&mut *tx).execute(include_str!("retention.sql")).await?;
        sqlx::query("INSERT INTO state(id,json) VALUES(1,?1)")
            .bind(state)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO counters VALUES(1,?1)")
            .bind(number(sequence)?)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
    } else {
        let batch_installed: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='retention_batch')")
            .fetch_one(&mut *db)
            .await?;
        if !batch_installed {
            let mut tx = db.begin().await?;
            (&mut *tx).execute(include_str!("retention.sql")).await?;
            tx.commit().await?;
        }
        let empty: bool = sqlx::query_scalar("SELECT NOT EXISTS(SELECT 1 FROM retention)")
            .fetch_one(&mut *db)
            .await?;
        if empty {
            sqlx::query("INSERT INTO retention SELECT conversation,count(*),min(sequence) FROM messages GROUP BY conversation")
                .execute(&mut *db).await?;
        }
    }
    Ok(())
}
