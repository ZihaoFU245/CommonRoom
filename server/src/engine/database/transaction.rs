//! Shared transaction lifetime; every operation's SQL stays in its backend.
use super::{
    Error, MessageWrite, Result,
    metadata::{MetadataWrite, WriteResult},
};
pub(super) enum WriteRequest<'a> {
    Command(&'a super::CommandWrite<'a>),
    Message(&'a MessageWrite<'a>),
    Metadata(&'a MetadataWrite<'a>),
    Media(&'a super::media::MediaWrite<'a>),
    Profile(&'a super::profile::ProfileWrite<'a>),
}
impl super::Connection {
    pub(super) async fn save_write_async(
        &mut self,
        request: &WriteRequest<'_>,
        database: &super::Database,
    ) -> Result<WriteResult> {
        if !self.is_autocommit() {
            return Err(Error::Conversion(
                "Native write requires an independent transaction",
            ));
        }
        self.save_root_write_async(request, database).await
    }

    async fn save_root_write_async(
        &mut self,
        request: &WriteRequest<'_>,
        database: &super::Database,
    ) -> Result<WriteResult> {
        use sqlx::Connection as _;
        self.ensure_available()?;
        let started = std::time::Instant::now();
        let backend = self.backend.get_mut();
        let failed = &mut self.failed;
        let result = async move {
            match backend {
                super::Backend::Sqlite(db) => {
                    let mut tx = db.begin().await?;
                    let applied = apply_sqlite(&mut tx, request).await?;
                    let total: i64 = sqlx::query_scalar("SELECT total_changes()")
                        .fetch_one(&mut *tx)
                        .await?;
                    database.check_owner().await?;
                    // Losing/cancelling a COMMIT acknowledgement has an unknown
                    // outcome on either backend. Do not reuse this dispatcher.
                    failed.set(true);
                    let committed = tx.commit().await;
                    // A server-reported rejection has a known outcome. SQLx
                    // rolls back SQLite's still-open transaction on drop.
                    // Transport loss and cancellation remain ambiguous.
                    if committed.is_ok() || committed.as_ref().is_err_and(known_commit_rejection) {
                        failed.set(false);
                    }
                    committed?;
                    Ok((
                        applied,
                        Some(
                            u64::try_from(total)
                                .map_err(|_| Error::Conversion("Invalid SQLite change count"))?,
                        ),
                    ))
                }
                super::Backend::Postgres(db) => {
                    let mut tx = db.begin().await?;
                    let applied = apply_postgres(&mut tx, request).await?;
                    database.check_owner().await?;
                    failed.set(true);
                    let committed = tx.commit().await;
                    // A server-reported rejection has a known outcome. SQLx
                    // rolls back SQLite's still-open transaction on drop.
                    // Transport loss and cancellation remain ambiguous.
                    if committed.is_ok() || committed.as_ref().is_err_and(known_commit_rejection) {
                        failed.set(false);
                    }
                    committed?;
                    Ok((applied, None))
                }
                super::Backend::Closed => Err(Error::RestartRequired),
            }
        }
        .await;
        database.observe_transaction(result.is_ok());
        tracing::debug!(
            elapsed_us = started.elapsed().as_micros(),
            success = result.is_ok(),
            "Database write transaction completed"
        );
        let (applied, total) = self.checked(result)?;
        if let Some(total) = total {
            self.changes.set(total);
        } else {
            self.changes.add(applied.changed);
        }
        Ok(applied)
    }
    // The crash fixture holds a real native command transaction until its
    // subprocess is killed, without letting dispatchers join an outer scope.
    #[cfg(test)]
    pub(in crate::engine) fn apply_test_sqlite_command(
        &self,
        request: &super::CommandWrite<'_>,
    ) -> Result<()> {
        let mut backend = self.backend.borrow_mut();
        let super::Backend::Sqlite(connection) = &mut *backend else {
            return Err(Error::Conversion("Crash fixture requires SQLite"));
        };
        super::runtime::run(super::sqlite::receipts::apply_command(connection, request)).map(|_| ())
    }
}

async fn apply_sqlite(
    db: &mut sqlx::SqliteConnection,
    request: &WriteRequest<'_>,
) -> Result<WriteResult> {
    match request {
        WriteRequest::Command(request) => super::sqlite::receipts::apply_command(db, request).await,
        WriteRequest::Message(request) => super::sqlite::messages::apply_message(db, request).await,
        WriteRequest::Metadata(request) => super::sqlite::metadata::apply(db, request).await,
        WriteRequest::Media(request) => super::sqlite::media::apply(db, request).await,
        WriteRequest::Profile(request) => super::sqlite::profile::apply(db, request).await,
    }
}
async fn apply_postgres(
    db: &mut sqlx::PgConnection,
    request: &WriteRequest<'_>,
) -> Result<WriteResult> {
    match request {
        WriteRequest::Command(request) => {
            super::postgres::receipts::apply_command(db, request).await
        }
        WriteRequest::Message(request) => {
            super::postgres::messages::apply_message(db, request).await
        }
        WriteRequest::Metadata(request) => super::postgres::metadata::apply(db, request).await,
        WriteRequest::Media(request) => super::postgres::media::apply(db, request).await,
        WriteRequest::Profile(request) => super::postgres::profile::apply(db, request).await,
    }
}

// A database error is not always a deterministic rejection (for example a disk
// I/O error or SQLSTATE 40003). Only clear the ambiguity latch for known aborts.
fn known_commit_rejection(error: &sqlx::Error) -> bool {
    let sqlx::Error::Database(error) = error else {
        return false;
    };
    let Some(code) = error.code() else {
        return false;
    };
    if error
        .try_downcast_ref::<sqlx::postgres::PgDatabaseError>()
        .is_some()
    {
        return code.starts_with("23")
            || code.starts_with("40") && code != "40003"
            || matches!(code.as_ref(), "55P03" | "57014");
    }
    error
        .try_downcast_ref::<sqlx::sqlite::SqliteError>()
        .is_some()
        && code
            .parse::<i32>()
            .is_ok_and(|code| matches!(code & 255, 5 | 6 | 19))
}
