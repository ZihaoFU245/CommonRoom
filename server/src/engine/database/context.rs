//! Operation handles acquire independent SQLite or PostgreSQL reader/writer leases.
use super::{Database, Result, dispatcher::Lease};
use std::{ops::Deref, sync::Arc};

#[derive(Clone)]
pub(crate) struct Handle {
    database: Arc<Database>,
}

impl Handle {
    pub(crate) fn new(database: Arc<Database>) -> Self {
        Self { database }
    }

    #[cfg(test)]
    pub(crate) fn lock(&self) -> Result<Lease<'_>> {
        super::runtime::run(self.acquire())
    }

    pub(super) async fn acquire_read(&self) -> Result<Lease<'_>> {
        self.database.acquire_reader().await
    }

    pub(super) async fn acquire(&self) -> Result<Lease<'_>> {
        self.database.acquire().await
    }
}

impl Deref for Handle {
    type Target = Database;

    fn deref(&self) -> &Database {
        &self.database
    }
}
