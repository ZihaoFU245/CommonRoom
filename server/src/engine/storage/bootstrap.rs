use super::*;

impl Engine {
    pub(crate) fn history_store(&self) -> &std::sync::Arc<super::history::HistoryStore> {
        &self.store.history
    }

    pub(crate) fn open_configured(
        data: &Path,
        prepared: &crate::config::PreparedConfig,
        postgres_url: Option<&str>,
    ) -> Result<Self, EngineError> {
        let path = data.join("chat.sqlite");
        let lock = database::lock_database_file(&path)?;
        prepared
            .ensure_unchanged(data)
            .map_err(EngineError::Conflict)?;
        match postgres_url {
            Some(url) => Self::open_postgres_locked(
                url,
                lock,
                prepared
                    .config
                    .database
                    .postgres_pool
                    .clone()
                    .unwrap_or_default(),
            ),
            None => Self::open_sqlite_locked(&path, lock),
        }
    }

    #[cfg(test)]
    pub(crate) fn open(path: &Path) -> Result<Self, EngineError> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(EngineError::from)?;
        }
        Self::open_sqlite_locked(path, database::lock_database_file(path)?)
    }

    fn open_sqlite_locked(path: &Path, lock: Option<std::fs::File>) -> Result<Self, EngineError> {
        let memory = path == Path::new(":memory:");
        let location = if memory {
            format!(
                "file:chat-{}?mode=memory&cache=shared",
                uuid::Uuid::new_v4()
            )
        } else {
            path.to_string_lossy().into_owned()
        };
        let db = Connection::open(&location).map_err(EngineError::from)?;
        initialize(&db)?;
        Self::from_database(db, lock, &location, Default::default())
    }

    #[cfg(test)]
    pub(crate) fn open_postgres(url: &str) -> Result<Self, EngineError> {
        Self::open_postgres_locked(url, None, Default::default())
    }

    #[cfg(test)]
    pub(crate) fn open_postgres_in_folder_with_pool(
        url: &str,
        path: &Path,
        limits: crate::config::PostgresPoolConfig,
    ) -> Result<Self, EngineError> {
        Self::open_postgres_locked(url, database::lock_database_file(path)?, limits)
    }

    fn open_postgres_locked(
        url: &str,
        lock: Option<std::fs::File>,
        limits: crate::config::PostgresPoolConfig,
    ) -> Result<Self, EngineError> {
        let db = Connection::postgres(url, false)?;
        initialize(&db)?;
        Self::from_database(db, lock, url, limits)
    }

    fn from_database(
        db: Connection,
        lock: Option<std::fs::File>,
        location: &str,
        limits: crate::config::PostgresPoolConfig,
    ) -> Result<Self, EngineError> {
        let StoredMetadata {
            mut data,
            authorization,
            positions: read_positions,
        } = StoredMetadata::load(&db)?;
        data.sessions.retain(|_, session| session.expires > now());
        let db = std::sync::Arc::new(database::Database::from_connection(
            db, location, lock, limits,
        )?);
        let mut engine = Self {
            color_revision: 0,
            committed_colors: Default::default(),
            bot_index: crate::bots::models::Index::build(&data),
            authorization,
            presence: Default::default(),
            bot_budgets: std::sync::Mutex::new(BTreeMap::new()),
            push: None,
            push_sessions_by_account: Self::indexed_push_sessions(&data),
            data,
            revision: 0,
            recovery_failed: false,
            recovery_attempted: false,
            metadata_dirty: false,
            read_model: Default::default(),
            read_clock: 0,
            instance: uuid::Uuid::new_v4().to_string(),
            read_revisions: BTreeMap::new(),
            changed_conversation: None,
            max_users: 64,
            max_rooms: 64,
            max_messages: 1000,
            media: Default::default(),
            store: Store {
                history: std::sync::Arc::new(super::history::HistoryStore::new(db.clone())),
                db: database::Handle::new(db),
                read_positions,
            },
        };
        engine.committed_colors = std::sync::Arc::new(engine.color_directory());
        Ok(engine)
    }
}

fn initialize(db: &Connection) -> Result<(), EngineError> {
    let mut data = Data::default();
    data.policy.assignments.push(authorization::Assignment {
        account_id: "console".into(),
        group: authorization::Group::Su,
        scope: authorization::Scope::Server,
    });
    db.initialize(&state_json(&data)?, data.next_sequence)?;
    Ok(())
}
