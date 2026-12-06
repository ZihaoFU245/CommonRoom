//! SQLite schema validation happens before persistent journal settings change.
use super::super::{Error, Result, SQLITE_SCHEMA_VERSION, message::number};
use sqlx::{Connection as _, Executor as _, SqliteConnection};

pub(in crate::engine::database) async fn initialize(
    db: &mut SqliteConnection,
    state: &str,
    sequence: u64,
) -> Result<()> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await?;
    if version != 0 && version != i64::from(SQLITE_SCHEMA_VERSION) {
        return Err(Error::InvalidRequest(
            "Unsupported SQLite schema; only current v21 is supported.",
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
    }
    (&mut *db)
        .execute("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
        .await?;
    if version == 0 {
        let mut tx = db.begin().await?;
        (&mut *tx).execute(include_str!("schema.sql")).await?;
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
