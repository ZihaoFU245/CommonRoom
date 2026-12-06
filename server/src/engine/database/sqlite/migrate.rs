//! Offline SQLite schema migration. v21 -> v22 installs the conversation-id
//! uniqueness invariant that the runtime write path relies on.
use super::super::{Error, Result, SQLITE_SCHEMA_VERSION, SqliteMigrationReport};
use super::bootstrap::{CONVERSATION_INDEX_SQL, verify_conversation_index};
use crate::engine::helpers::private_key;
use sqlx::{Connection as _, SqliteConnection};
use std::collections::{BTreeMap, BTreeSet};

struct PrivateEntity {
    key: String,
    revision: i64,
}

pub(in crate::engine::database) async fn migrate(
    db: &mut SqliteConnection,
) -> Result<SqliteMigrationReport> {
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await?;
    let from = u32::try_from(version)
        .map_err(|_| Error::InvalidData("Invalid SQLite schema version.".into()))?;
    let mut report = SqliteMigrationReport {
        from,
        to: from,
        ..Default::default()
    };
    if from == SQLITE_SCHEMA_VERSION {
        verify_conversation_index(db).await?;
        check_integrity(db).await?;
        report.already_current = true;
        return Ok(report);
    }
    if from != 21 {
        return Err(Error::InvalidData(format!(
            "Unsupported SQLite schema v{from}; only v21 can migrate to v{SQ}.",
            SQ = SQLITE_SCHEMA_VERSION
        )));
    }
    let mut transaction = db.begin_with("BEGIN IMMEDIATE").await?;
    check_integrity(&mut transaction).await?;
    repair(&mut transaction, &mut report).await?;
    sqlx::query("DROP INDEX IF EXISTS entities_id")
        .execute(&mut *transaction)
        .await?;
    sqlx::query(CONVERSATION_INDEX_SQL)
        .execute(&mut *transaction)
        .await?;
    sqlx::query(&format!("PRAGMA user_version={SQLITE_SCHEMA_VERSION}"))
        .execute(&mut *transaction)
        .await?;
    verify_conversation_index(&mut transaction).await?;
    check_integrity(&mut transaction).await?;
    transaction.commit().await?;

    // At this point v22 is committed even if another SQLite reader pins the WAL.
    match sqlx::query_scalar::<_, i64>("PRAGMA wal_checkpoint(TRUNCATE)")
        .fetch_one(&mut *db)
        .await
    {
        Ok(0) => {}
        Ok(_) => tracing::warn!("SQLite migration committed; WAL checkpoint is busy."),
        Err(error) => tracing::warn!(%error, "SQLite migration committed; WAL checkpoint failed."),
    }
    report.to = SQLITE_SCHEMA_VERSION;
    Ok(report)
}

async fn check_integrity(db: &mut SqliteConnection) -> Result<()> {
    let rows: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_all(&mut *db)
        .await?;
    if rows.as_slice() != ["ok"] {
        return Err(Error::InvalidData(
            "SQLite integrity check failed; restore a backup before migrating.".into(),
        ));
    }
    let foreign_keys: i64 = sqlx::query_scalar("SELECT count(*) FROM pragma_foreign_key_check")
        .fetch_one(&mut *db)
        .await?;
    if foreign_keys != 0 {
        return Err(Error::InvalidData(
            "SQLite foreign-key check failed; restore a backup before migrating.".into(),
        ));
    }
    Ok(())
}

async fn repair(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    report: &mut SqliteMigrationReport,
) -> Result<()> {
    let accounts: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT key,json_extract(json,'$.id') FROM entities WHERE kind='account'")
            .fetch_all(&mut **transaction)
            .await?;
    let mut names = BTreeMap::new();
    for (name, id) in accounts {
        let id =
            id.ok_or_else(|| Error::InvalidData(format!("Account {name:?} has no stored id.")))?;
        if names.insert(id, name.clone()).is_some() {
            return Err(Error::InvalidData(format!(
                "Account {name:?} shares an id with another account."
            )));
        }
    }

    let rooms: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT key,json_extract(json,'$.id') FROM entities WHERE kind='room'")
            .fetch_all(&mut **transaction)
            .await?;
    let mut room_ids = BTreeSet::new();
    for (key, id) in rooms {
        let id = id.ok_or_else(|| Error::InvalidData(format!("Room {key:?} has no stored id.")))?;
        if !room_ids.insert(id) {
            return Err(Error::InvalidData(format!(
                "Room {key:?} shares a conversation id with another room; repair it manually."
            )));
        }
    }

    let private: Vec<(String, i64, Option<String>)> = sqlx::query_as(
        "SELECT key,revision,json_extract(json,'$.id') FROM entities WHERE kind='private' \
         ORDER BY revision DESC, key",
    )
    .fetch_all(&mut **transaction)
    .await?;
    let mut groups: BTreeMap<String, Vec<PrivateEntity>> = BTreeMap::new();
    for (key, revision, id) in private {
        let id = id.ok_or_else(|| {
            Error::InvalidData(format!("Private conversation {key:?} has no stored id."))
        })?;
        groups
            .entry(id)
            .or_default()
            .push(PrivateEntity { key, revision });
    }

    let stored_keys: BTreeMap<_, _> = groups
        .iter()
        .flat_map(|(id, rows)| rows.iter().map(move |row| (row.key.as_str(), id)))
        .collect();
    for (id, rows) in &groups {
        let canonical = canonical_key(id, &names)?;
        if stored_keys
            .get(canonical.as_str())
            .is_some_and(|owner| *owner != id)
        {
            return Err(Error::InvalidData(format!(
                "Private conversation key {canonical:?} belongs to another conversation; repair it manually."
            )));
        }
        let keep = rows
            .iter()
            .find(|row| row.key == canonical)
            .unwrap_or(&rows[0]);
        let rekey = keep.key != canonical;
        if rows.len() == 1 && !rekey {
            continue;
        }

        report.cursors_merged += merge_cursors(transaction, rows, &canonical).await?;

        for row in rows {
            if row.key == keep.key {
                continue;
            }
            sqlx::query("DELETE FROM entities WHERE kind='private' AND key=?1")
                .bind(&row.key)
                .execute(&mut **transaction)
                .await?;
            report.duplicate_entities_removed += 1;
        }
        // Different keys could have published independent revisions for this id.
        // Advance beyond both so clients reload any history cached before repair.
        let revision = if rows.len() > 1 {
            rows[0].revision.checked_add(1).ok_or_else(|| {
                Error::InvalidData(format!(
                    "Private conversation {id:?} has exhausted its revision."
                ))
            })?
        } else {
            keep.revision
        };
        sqlx::query("UPDATE entities SET key=?1,revision=?2 WHERE kind='private' AND key=?3")
            .bind(&canonical)
            .bind(revision)
            .bind(&keep.key)
            .execute(&mut **transaction)
            .await?;
        report.private_keys_repaired += usize::from(rekey);
    }
    Ok(())
}

async fn merge_cursors(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    rows: &[PrivateEntity],
    canonical: &str,
) -> Result<usize> {
    let target = format!("dm:{canonical}");
    for row in rows.iter().filter(|row| row.key != canonical) {
        let old = format!("dm:{}", row.key);
        sqlx::query(
            "INSERT INTO read_positions(username,conversation,sequence) \
             SELECT username,?1,sequence FROM read_positions WHERE conversation=?2 \
             ON CONFLICT(username,conversation) DO UPDATE SET sequence=max(sequence,excluded.sequence)",
        )
        .bind(&target)
        .bind(&old)
        .execute(&mut **transaction)
        .await?;
        sqlx::query("DELETE FROM read_positions WHERE conversation=?1")
            .bind(&old)
            .execute(&mut **transaction)
            .await?;
    }
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM read_positions WHERE conversation=?1")
            .bind(target)
            .fetch_one(&mut **transaction)
            .await?;
    usize::try_from(count).map_err(|_| Error::Conversion("Invalid merged read cursor count"))
}

fn canonical_key(id: &str, names: &BTreeMap<String, String>) -> Result<String> {
    let Some((left, right)) = id.split_once(':') else {
        return Err(Error::InvalidData(format!(
            "Private conversation {id:?} has an invalid id."
        )));
    };
    let left = names.get(left).ok_or_else(|| {
        Error::InvalidData(format!(
            "Private conversation {id:?} refers to a missing account."
        ))
    })?;
    let right = names.get(right).ok_or_else(|| {
        Error::InvalidData(format!(
            "Private conversation {id:?} refers to a missing account."
        ))
    })?;
    Ok(private_key(left, right))
}
