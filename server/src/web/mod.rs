mod account_updates;
pub(crate) mod admission;
mod attachments;
pub(crate) mod auth;
pub(crate) mod avatars;
mod browser_messages;
mod build_info;
mod client_metrics;
pub(crate) mod colors;
mod display_names;
mod error;
mod metadata_commands;
pub(crate) mod metrics;
pub(crate) mod notifications;
mod preferences;
pub(crate) mod principal;
mod profiles;
mod query_commands;
mod revalidation;
mod room_cleanup;
mod rooms;
pub(crate) use error::{ApiError, error};
pub(crate) mod bot_commands;
mod cleanup_commands;
pub(crate) mod commands;
mod deadline_io;
pub(crate) mod deltas;
pub(crate) mod history;
pub(crate) mod http_server;
pub(crate) mod library;
pub(crate) mod login_limits;
pub(crate) mod media;
pub(crate) mod media_resolve;
pub(crate) mod mutations;
pub(crate) mod security;
pub(crate) mod snapshots;
pub(crate) mod socket;
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)] // Test fixtures intentionally assert success.
mod tests;
pub(crate) mod transport;
pub(crate) mod updates;

use crate::{config::Config, engine::Engine};
use axum::{
    Json, Router,
    body::Bytes,
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::json;
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex, RwLock},
};
use tokio::sync::broadcast;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    All,
    Metadata(Arc<crate::engine::MetadataNotice>),
    Presence,
    Shutdown,
    Read(String),
    Account(String),
    Avatar(String),
    Media(Option<String>, Option<String>),
    Conversation(String),
    BotCommands(String),
    BotCatalogues(Arc<std::collections::BTreeSet<String>>),
}

impl Change {
    pub(crate) fn command(change: crate::engine::CommandChange) -> Option<Self> {
        match change {
            crate::engine::CommandChange::Unchanged => None,
            crate::engine::CommandChange::Metadata(notice) => Some(Self::Metadata(notice)),
            crate::engine::CommandChange::Conversation(id) => Some(Self::Conversation(id)),
        }
    }
}

#[derive(Clone)]
pub struct App {
    pub media: Option<Arc<crate::media::MediaStorage>>,
    pub engine: Arc<RwLock<Engine>>,
    pub attempts: Arc<Mutex<login_limits::LoginLimits>>,
    pub changes: broadcast::Sender<Change>,
    pub config: Arc<Config>,
    pub admission: Arc<admission::Admission>,
    pub io_jobs: Arc<tokio::sync::Semaphore>,
    pub password_jobs: Arc<tokio::sync::Semaphore>,
    pub snapshots: Arc<Mutex<snapshots::SnapshotCache>>,
    pub(crate) mutations: Arc<mutations::Coordinator>,
    pub bot_runtimes: crate::bots::runtime::Hub,
    pub stopping: Arc<std::sync::atomic::AtomicBool>,
    pub shutdown: Arc<tokio::sync::Notify>,
}
impl App {
    pub(crate) fn new(
        mut engine: Engine,
        config: Config,
        media: Option<Arc<crate::media::MediaStorage>>,
    ) -> Result<Self, std::num::TryFromIntError> {
        engine.configure_quote_media(&config);
        let limits = &config.server;
        Ok(Self {
            media,
            engine: Arc::new(RwLock::new(engine)),
            attempts: Default::default(),
            changes: broadcast::channel(256).0,
            admission: Arc::new(admission::Admission::new(limits.clone())),
            io_jobs: Arc::new(tokio::sync::Semaphore::new(usize::try_from(
                limits.io_jobs,
            )?)),
            password_jobs: Arc::new(tokio::sync::Semaphore::new(usize::try_from(
                limits.password_jobs,
            )?)),
            snapshots: Arc::new(Mutex::new(snapshots::SnapshotCache::new(
                limits.cache.snapshots.clone(),
            ))),
            mutations: Arc::new(mutations::Coordinator::new(std::time::Duration::from_secs(
                limits.ordering_timeout_seconds,
            ))),
            config: Arc::new(config),
            bot_runtimes: Default::default(),
            stopping: Arc::default(),
            shutdown: Arc::default(),
        })
    }

    pub(crate) fn begin_shutdown(&self) {
        use std::sync::atomic::Ordering;
        if !self.stopping.swap(true, Ordering::SeqCst) {
            self.shutdown.notify_waiters();
            let _ = self.changes.send(Change::Shutdown);
        }
    }

    pub(crate) async fn wait_for_shutdown(&self) {
        let notified = self.shutdown.notified();
        tokio::pin!(notified);
        // Register before reading the flag so shutdown cannot fall between them.
        notified.as_mut().enable();
        if !self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            notified.await;
        }
    }

    pub(crate) fn password_permit(
        &self,
    ) -> Result<tokio::sync::OwnedSemaphorePermit, crate::engine::EngineError> {
        self.password_jobs.clone().try_acquire_owned().map_err(|_| {
            metrics::increment(&self.admission.metrics.password_rejections);
            crate::engine::EngineError::Overloaded("Password workers busy; retry shortly.".into())
        })
    }
    pub fn io_permit(&self) -> Result<admission::IoPermit, crate::engine::EngineError> {
        admission::io_permit(&self.io_jobs, &self.admission.metrics)
    }

    /// Capture or validate owned metadata with a short memory guard, using a
    /// worker only on contention. Database futures run outside this guard.
    pub(crate) async fn inspect_engine<T, E>(
        &self,
        inspect: impl FnOnce(&Engine, &Config) -> Result<T, E> + Send + 'static,
    ) -> Result<T, E>
    where
        T: Send + 'static,
        E: From<crate::engine::EngineError> + Send + 'static,
    {
        match self.engine.try_read() {
            Ok(engine) => {
                return std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    engine.ensure_memory().map_err(E::from)?;
                    inspect(&engine, &self.config)
                }))
                .map_err(|_| {
                    E::from(crate::engine::EngineError::unavailable(
                        "Engine inspection failed",
                    ))
                })?;
            }
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err(E::from(crate::engine::EngineError::unavailable(
                    "Engine state poisoned",
                )));
            }
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        let app = self.clone();
        tokio::task::spawn_blocking(move || {
            let engine = app.engine_read_state().map_err(E::from)?;
            inspect(&engine, &app.config)
        })
        .await
        .map_err(|error| E::from(crate::engine::EngineError::unavailable(error)))?
    }

    pub(crate) async fn checkpoint_after_jobs(&self) -> Result<(), crate::engine::EngineError> {
        use crate::engine::EngineError;
        if !self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(EngineError::Internal(
                "Shutdown requires stopped admission.".into(),
            ));
        }
        // Accepted operations retain these permits through commit/publication,
        // including cancelled HTTP/console work and password-only login jobs.
        loop {
            let _io = self
                .io_jobs
                .clone()
                .acquire_many_owned(self.config.server.io_jobs)
                .await
                .map_err(EngineError::unavailable)?;
            let _password = self
                .password_jobs
                .clone()
                .acquire_many_owned(self.config.server.password_jobs)
                .await
                .map_err(EngineError::unavailable)?;
            if self.mutations.recovering() {
                drop(_password);
                drop(_io);
                self.mutations.wait_for_recovery().await;
                continue;
            }
            let checkpoint = self
                .inspect_engine(|engine, _| Ok::<_, EngineError>(engine.checkpoint_async()))
                .await?;
            checkpoint.await?;
            self.io_jobs.close();
            self.password_jobs.close();
            return Ok(());
        }
    }

    // Fail closed after a panic; a poisoned engine may contain a partial mutation.
    #[cfg(test)]
    pub fn engine(&self) -> Result<mutations::EngineGuard<'_>, crate::engine::EngineError> {
        let metadata = self.mutations.exclusive()?;
        let engine = self.engine.write().map_err(|_| {
            crate::engine::EngineError::Unavailable(
                "Server state unavailable; restart the service.".into(),
            )
        })?;
        engine.ensure_recovered()?;
        Ok(mutations::EngineGuard {
            engine,
            _metadata: metadata,
        })
    }
    // Extra tabs only change a counter; preserve shared baselines unless the
    // visible online directory changes.
    pub(crate) fn update_presence(
        &self,
        old: Option<&str>,
        current: Option<&str>,
    ) -> Result<(), String> {
        let mut engine = self.engine.write().map_err(|_| {
            crate::engine::EngineError::Unavailable(
                "Server state unavailable; restart the service.".into(),
            )
        })?;
        engine.ensure_memory()?;
        let disconnected = old.is_some_and(|name| engine.disconnect(name));
        let connected = current.is_some_and(|name| engine.connect(name));
        if disconnected || connected {
            let _ = self.changes.send(Change::Presence);
        }
        Ok(())
    }
    fn engine_read_state(
        &self,
    ) -> Result<std::sync::RwLockReadGuard<'_, Engine>, crate::engine::EngineError> {
        let engine = self.engine.read().map_err(|_| {
            crate::engine::EngineError::Unavailable(
                "Server state unavailable; restart the service.".into(),
            )
        })?;
        engine.ensure_memory()?;
        Ok(engine)
    }
    #[cfg(test)]
    pub fn engine_read(
        &self,
    ) -> Result<std::sync::RwLockReadGuard<'_, Engine>, crate::engine::EngineError> {
        let engine = self.engine_read_state()?;
        engine.ensure_recovered()?;
        Ok(engine)
    }
    #[cfg(test)]
    fn engine_read_api(&self) -> Result<std::sync::RwLockReadGuard<'_, Engine>, ApiError> {
        self.engine_read().map_err(ApiError::from)
    }
    #[cfg(test)]
    fn engine_api(&self) -> Result<mutations::EngineGuard<'_>, ApiError> {
        self.engine().map_err(ApiError::from)
    }
}

pub fn router(app: App) -> Router {
    let mut registry = metrics::Registry::new(&app.config.base_url);
    let bots = crate::bots::routes(&mut registry);
    use axum::http::Method;
    let mut shared_path =
        |path, method| registry.register_bot(path, &[method], crate::bots::version::Access::Shared);
    let shared = Router::new()
        .merge(bots)
        .route(
            shared_path("/api/avatars", Method::POST),
            post(avatars::set),
        )
        .route(
            shared_path("/api/avatars/uploads", Method::POST),
            post(avatars::allocate),
        )
        .route(
            shared_path("/api/avatars/uploads/{id}/complete", Method::POST),
            post(avatars::complete),
        )
        .route(
            shared_path("/api/avatars/{id}/file", Method::GET),
            get(avatars::download),
        )
        .route(
            shared_path("/api/avatars/{id}/info", Method::GET),
            get(avatars::info),
        )
        .route(
            shared_path("/api/avatars/{id}/link", Method::GET),
            get(avatars::link),
        )
        .route(
            shared_path("/api/media/config", Method::GET),
            get(media::config),
        )
        .route(
            shared_path("/api/media/resolve", Method::POST),
            post(media_resolve::resolve),
        )
        .route(shared_path("/api/library", Method::GET), get(library::list))
        .route(
            shared_path("/api/library/{id}", Method::POST),
            post(library::change),
        )
        .route(
            shared_path("/api/media/uploads", Method::POST),
            post(media::allocate),
        )
        .route(
            shared_path("/api/media/uploads/{id}/complete", Method::POST),
            post(media::complete),
        )
        .route(
            shared_path("/api/media/uploads/{id}/abandon", Method::POST),
            post(media::abandon),
        )
        .route(
            shared_path("/api/media/{id}/file", Method::GET),
            get(media::download),
        )
        .route(
            shared_path("/api/media/{id}/info", Method::GET),
            get(media::info),
        )
        .route(
            shared_path("/api/media/{id}/link", Method::GET),
            get(media::link),
        )
        .route(shared_path("/api/me", Method::GET), get(auth::me))
        .route(
            shared_path("/api/history", Method::GET),
            get(history::history),
        )
        .route(shared_path("/api/read", Method::POST), post(history::read))
        .route(
            shared_path("/api/messages", Method::POST),
            post(crate::bots::shared::message).layer(axum::extract::DefaultBodyLimit::max(
                crate::limits::BOT_TEXT_BODY_BYTES,
            )),
        )
        .route(
            shared_path("/api/reactions", Method::PUT),
            put(crate::bots::shared::reaction),
        )
        .route(shared_path("/api/color", Method::POST), post(colors::set))
        .route(
            shared_path("/api/bot-commands", Method::GET),
            get(bot_commands::get),
        )
        .route(shared_path("/ws", Method::GET), get(socket::upgrade))
        .route(
            shared_path("/api/displayname", Method::POST),
            post(display_names::set_display_name),
        )
        .route(
            shared_path("/api/media", Method::GET),
            get(attachments::list).layer(axum::Extension(attachments::Cache::default())),
        )
        .route(
            shared_path("/api/rooms/{room}/avatar/uploads", Method::POST),
            post(avatars::allocate_room),
        )
        .route(
            shared_path(
                "/api/rooms/{room}/avatar/uploads/{id}/complete",
                Method::POST,
            ),
            post(avatars::complete_room),
        )
        .route_layer(middleware::from_fn(crate::bots::version::enforce));
    let mut path = |path| registry.register("", path);
    let routes = Router::new()
        .merge(shared)
        .route(
            path("/api/bot-interrupt"),
            post(crate::bots::interrupt::request),
        )
        .route(path("/api/login"), post(auth::login))
        .route(path("/api/register"), post(auth::register))
        .route(path("/api/logout"), post(auth::logout))
        .route(path("/api/sync"), post(auth::background_sync))
        .route(path("/api/account"), post(account_updates::update))
        .route(path("/api/rooms/{id}"), post(rooms::update))
        .route(path("/api/rooms/{id}/cleanup"), post(room_cleanup::update))
        .route(
            path("/api/session"),
            get(auth::session_status).post(auth::update_session),
        )
        .route(
            path("/api/session/devices"),
            get(auth::signed_in_devices).post(auth::revoke_device),
        )
        .route(path("/api/version"), get(build_info::version))
        .route(path("/api/preferences"), post(preferences::set))
        .route(
            path("/api/notifications/push"),
            get(notifications::status).post(notifications::update),
        )
        .route(client_metrics::PATH, post(client_metrics::drop_batch))
        .route(path("/api/health"), get(|| async { "ok" }));
    let routes = if app.config.base_url == "/" {
        routes
    } else {
        Router::new().nest(app.config.base_url.trim_end_matches('/'), routes)
    };
    let bot_routes = Arc::new(std::mem::take(&mut registry.bot_routes));
    app.admission.metrics.register_routes(registry);
    routes
        .layer(axum::extract::DefaultBodyLimit::max(
            crate::limits::BROWSER_BODY_BYTES,
        ))
        .layer(middleware::from_fn_with_state(app.clone(), admission::http))
        .layer(middleware::from_fn_with_state(app.clone(), metrics::http))
        .layer(tower_http::trace::TraceLayer::new_for_http())
        .layer(middleware::from_fn_with_state(
            app.clone(),
            security::security,
        ))
        .layer(middleware::from_fn_with_state(
            app.clone(),
            metrics::observe,
        ))
        .layer(axum::Extension(bot_routes))
        .with_state(app)
}
