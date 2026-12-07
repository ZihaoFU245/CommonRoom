//! Explicit offline SQLite HEAD -> empty PostgreSQL transfer. Source is read-only;
//! target schema, data, derived indexes and version become visible in one commit.
use super::maintenance::{
    lock_database_file, open_existing_sqlite, validate_sequence, validate_snapshot,
};
use super::{Connection, Error, Result, Row, Value};
use blake2::{Blake2s256, Digest};
use std::{collections::BTreeMap, path::Path};

struct Table {
    name: &'static str,
    columns: &'static [&'static str],
    keys: &'static [&'static str],
    derived: bool,
}
macro_rules! table {
    ($name:literal, [$($column:literal),+], [$($key:literal),+]) => {
        Table { name: $name, columns: &[$($column),+], keys: &[$($key),+], derived: false }
    };
}
const TABLES: &[Table] = &[
    table!("state", ["id", "json"], ["id"]),
    table!("counters", ["id", "sequence"], ["id"]),
    table!(
        "entities",
        ["kind", "key", "json", "revision"],
        ["kind", "key"]
    ),
    table!(
        "media",
        [
            "id",
            "uploader",
            "conversation",
            "size",
            "created",
            "ready",
            "unreferenced",
            "staging_clean",
            "json",
            "expires",
            "published",
            "deleting",
            "deleted",
            "cleanup_attempt",
            "staging_attempt"
        ],
        ["id"]
    ),
    Table {
        derived: true,
        ..table!("library_storage", ["id", "bytes", "objects"], ["id"])
    },
    table!(
        "library_owners",
        ["account_id", "media_id"],
        ["account_id", "media_id"]
    ),
    table!(
        "library_entries",
        ["account_id", "media_id", "position"],
        ["account_id", "media_id"]
    ),
    table!(
        "library_recents",
        ["account_id", "media_id", "used"],
        ["account_id", "media_id"]
    ),
    table!(
        "messages",
        ["conversation", "sequence", "json"],
        ["conversation", "sequence"]
    ),
    table!(
        "reactions",
        ["conversation", "sequence", "reaction", "username"],
        ["conversation", "sequence", "reaction", "username"]
    ),
    table!(
        "read_positions",
        ["username", "conversation", "sequence"],
        ["username", "conversation"]
    ),
    table!(
        "bot_receipts",
        [
            "account_id",
            "key",
            "digest",
            "conversation",
            "sequence",
            "created"
        ],
        ["account_id", "key"]
    ),
    table!(
        "bot_command_receipts",
        ["account_id", "key", "digest", "created", "outcome"],
        ["account_id", "key"]
    ),
    table!(
        "audit_entries",
        ["sequence", "entry_id", "json"],
        ["sequence"]
    ),
    table!(
        "auth_events",
        ["sequence", "at", "client", "username", "outcome"],
        ["sequence"]
    ),
    table!(
        "message_media",
        ["conversation", "sequence", "media_id"],
        ["conversation", "sequence", "media_id"]
    ),
    Table {
        derived: true,
        ..table!(
            "retention",
            ["conversation", "count", "oldest"],
            ["conversation"]
        )
    },
    Table {
        derived: true,
        ..table!(
            "message_accounts",
            ["name", "conversation", "sequence"],
            ["name", "sequence", "conversation"]
        )
    },
];

#[derive(Debug)]
pub(crate) struct TransferReport {
    pub(crate) rows: BTreeMap<String, u64>,
}

pub(crate) fn transfer_sqlite(
    source: &Path,
    destination: &str,
    validate_metadata: impl Fn(&Connection) -> Result<()>,
) -> Result<TransferReport> {
    let connection = open_existing_sqlite(source)?;
    let _lock = lock_database_file(source)?;
    let snapshot = connection.unchecked_transaction()?;
    validate_snapshot(&snapshot, &validate_metadata)?;

    let destination = Connection::postgres(destination, false)?;
    destination.acquire_postgres_owner()?;
    destination.require_empty_postgres()?;
    // A large offline COPY/verification may exceed normal request deadlines.
    destination
        .execute_batch("SET statement_timeout=0; SET idle_in_transaction_session_timeout=0;")?;
    let transaction = destination.unchecked_transaction()?;
    transaction.execute_batch(super::POSTGRES_SCHEMA)?;
    let mut report = TransferReport {
        rows: BTreeMap::new(),
    };
    for table in TABLES {
        let select = select_table(table, false);
        if !table.derived {
            let mut columns = table.columns.to_vec();
            let projected = matches!(table.name, "entities" | "messages");
            if projected {
                columns.push("projection");
            }
            transaction.copy_from(table.name, &columns, |sink| {
                snapshot.visit_rows(&select, |row| {
                    let mut record = values(row, table.columns.len())?;
                    if projected {
                        let raw: String = row.get(2)?;
                        record.push(Value::Text(if table.name == "entities" {
                            super::entity_projection(&raw)?
                        } else {
                            let conversation: String = row.get(0)?;
                            let sequence: i64 = row.get(1)?;
                            super::message_projection(&raw).map_err(|error| {
                                Error::InvalidData(format!(
                                    "Cannot transfer message {sequence} in conversation {conversation:?}: {error}."
                                ))
                            })?
                        }));
                    }
                    sink(record)
                })
            })?;
        }
        let expected = fingerprint(&snapshot, &select, table.columns.len())?;
        let actual = fingerprint(
            &transaction,
            &select_table(table, true),
            table.columns.len(),
        )?;
        if expected != actual {
            return Err(Error::InvalidData(format!(
                "Transfer verification failed for {}; target transaction rolled back.",
                table.name
            )));
        }
        report.rows.insert(table.name.into(), actual.0);
    }
    // Explicit imported identity values do not advance PostgreSQL sequences.
    for table in ["audit_entries", "auth_events"] {
        transaction.query_row(format!("SELECT setval(pg_get_serial_sequence('{table}','sequence'),coalesce(max(sequence),1),count(*)>0) FROM {table}"), [], |row| row.get::<_,i64>(0))?;
    }
    validate_metadata(&transaction)?;
    validate_sequence(&transaction)?;
    transaction.commit()?;
    // Closing a PostgreSQL socket sends Terminate without an acknowledgement;
    // its server-side session can briefly outlive close(). Release explicitly
    // and await the acknowledgement before an immediate first server startup.
    if let Err(error) = destination.release_postgres_owner() {
        tracing::warn!(%error, "Transfer committed; PostgreSQL ownership will be released when the session closes.");
    }
    Ok(report)
}

fn select_table(table: &Table, postgres: bool) -> String {
    let order = table
        .keys
        .iter()
        .map(|key| {
            let number = *key == "sequence"
                || *key == "id" && matches!(table.name, "state" | "counters" | "library_storage");
            if number {
                (*key).into()
            } else {
                format!(
                    "{key} COLLATE {}",
                    if postgres { "\"C\"" } else { "BINARY" }
                )
            }
        })
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "SELECT {} FROM {} ORDER BY {order}",
        table.columns.join(","),
        table.name
    )
}

fn values(row: &Row<'_>, columns: usize) -> Result<Vec<Value>> {
    (0..columns).map(|column| row.get(column)).collect()
}

fn fingerprint(db: &Connection, query: &str, columns: usize) -> Result<(u64, [u8; 32])> {
    let mut hash = Blake2s256::new();
    let mut count = 0u64;
    db.visit_rows(query, |row| {
        hash.update([255]);
        for value in values(row, columns)? {
            let (tag, bytes) = match value {
                Value::Null => (0, Vec::new()),
                Value::Integer(n) => (1, n.to_le_bytes().to_vec()),
                Value::Real(n) => (2, n.to_bits().to_le_bytes().to_vec()),
                Value::Text(s) => (3, s.into_bytes()),
                Value::Blob(b) => (4, b),
            };
            hash.update([tag]);
            hash.update(
                u64::try_from(bytes.len())
                    .map_err(|_| Error::Conversion("Row exceeds platform range"))?
                    .to_le_bytes(),
            );
            hash.update(bytes);
        }
        count = count
            .checked_add(1)
            .ok_or(Error::Conversion("Too many database rows"))?;
        Ok(())
    })?;
    Ok((count, hash.finalize().into()))
}
