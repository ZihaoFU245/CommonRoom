mod api;
pub(crate) mod auth;
mod control;
pub(crate) use control::{GLOBAL_COMMAND_VIEW, supported_command};
pub(crate) mod discovery;
pub(crate) mod error;
pub(crate) mod interrupt;
pub mod models;
mod mutations;
pub(crate) mod runtime;
pub(crate) mod shared;
pub(crate) mod socket;
pub(crate) mod version;

use blake2::{Blake2s256, Digest};

pub(crate) fn digest(secret: &str) -> String {
    format!("{:x}", Blake2s256::digest(secret.as_bytes()))
}

pub(crate) fn routes(
    registry: &mut crate::web::metrics::Registry,
) -> axum::Router<crate::web::App> {
    api::routes(registry)
}

pub(crate) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
