use super::*;
use super::{
    auth::cookie,
    security::{check_origin, trusted_proxy},
};
use axum::http::{HeaderMap, HeaderValue, header};

mod color_profiles;
mod command_dispatch;
mod ingress;
mod media_profiles;
mod registration;
mod resilience;
mod sessions;
mod snapshot_delivery;

pub(super) fn login_test_app() -> App {
    auth_test_app(Engine::open(std::path::Path::new(":memory:")).unwrap())
}

fn auth_test_app(mut engine: Engine) -> App {
    let (changes, _) = broadcast::channel(16);
    engine
        .provision(
            "alice",
            crate::engine::hash_password("correct-password").unwrap(),
            false,
            false,
        )
        .unwrap();
    App {
        media: None,
        engine: Arc::new(RwLock::new(engine)),
        attempts: Default::default(),
        changes,
        config: Arc::new(Config::default()),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(64)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    }
}
