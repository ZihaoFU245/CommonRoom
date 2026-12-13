//! ChatFS: a FUSE filesystem projection of a CommonRoom account.
//!
//! The long-lived `chatfsd` process owns the authenticated session, caches, the
//! upstream websocket and the local control/event sockets. Executable files in
//! the mounted tree are small shell launchers that forward one action to that
//! daemon, so filesystem paths stay the agent-facing interface while all
//! network and permission logic lives in one place.

#[cfg(target_os = "macos")]
extern crate fuser_macos as fuser;

pub mod api;
pub mod backend;
pub mod cli;
pub mod config;
pub mod error;
pub mod fs;
pub mod naming;

pub use fs::ChatFs;
