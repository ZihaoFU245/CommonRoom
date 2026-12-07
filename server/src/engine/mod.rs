mod accounts;
pub(crate) use accounts::BROWSER_SESSION_SECONDS;
mod auth_events;
pub(crate) mod invites;
pub(crate) use auth_events::{AuthEvent, AuthOutcome};
pub mod authorization;
mod avatar_store;
pub(crate) mod avatars;
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "tests/benchmarks.rs"]
mod benchmarks;
#[path = "../bots/engine.rs"]
mod bot_api;
#[path = "../bots/commands.rs"]
mod bots;
mod cleanup;
mod command_write;
pub(crate) use command_write::NativeCommand;
mod command_read;
pub(crate) use command_read::CommandRead;
pub(crate) mod colors;
mod database;
pub(crate) use database::{AttachmentShare, LibraryAction, LibraryList, LibraryWrite, MediaRead};
#[cfg(test)]
pub(crate) mod database_test {
    pub(crate) use super::database::tests::PostgresFixture;
    pub(crate) use super::database::{
        Connection, Encode, MetadataOp, MetadataWrite, SQLITE_SCHEMA_VERSION, block_on_storage,
        params,
    };
}
mod dispatch;
mod error;
mod helpers;
pub use error::EngineError;
mod read_position;
mod session_write;
pub(crate) use read_position::CursorWrite;
pub(crate) use session_write::AuthStore;
pub(crate) use session_write::{browser_session_id, browser_session_id_from_digest};
mod history;
mod history_write;
pub(crate) mod media;
mod media_allocation;
mod media_store;
pub(crate) use media_store::MediaStore;
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "tests/library.rs"]
pub(crate) mod library_tests;
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "tests/media.rs"]
mod media_tests;
pub(crate) use history_write::PendingHistory;
mod message_action;
pub(crate) use message_action::{BrowserActionPlan, BrowserOperation};
mod message_write;
pub(crate) use message_write::{PendingMessage, tell_content};
mod display_names;
mod messages;
mod metadata_write;
pub(crate) use metadata_write::RoomUpdate;
pub(crate) mod preferences;
pub(crate) use metadata_write::{MetadataPreparation, native_metadata_command};
mod models;
mod notices;
mod notification_filter;
mod notifications;
pub(crate) use notices::MetadataNotice;
mod presence;
mod profile;
mod queries;
mod read_model;
pub(crate) use read_model::ViewEpoch;
mod rooms;
pub(crate) mod snapshot;
mod storage;
pub(crate) use storage::{PendingCommand, check_database, require_current_schema, transfer_sqlite};
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)] // Test assertions fail the test on purpose.
mod tests;
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "tests/trust.rs"]
mod trust_tests;

use changes::MetadataChange;
use database::Connection;
#[cfg(test)]
use database::params;
pub(crate) use dispatch::CommandChange;
use dispatch::CommandContext;
pub use dispatch::sudo_command;
pub(crate) use helpers::session_digest;
use helpers::*;
pub use helpers::{hash_password, valid_name, verify_password};
pub(crate) use history::HistoryStore;
pub use history::{HistoryError, HistoryRange};
pub use models::*;
pub(crate) use read_model::{DeliveryStamp, MetadataClock, SnapshotStamp};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    path::Path,
};

const VISIBLE_HISTORY: usize = 50;

pub struct Engine {
    #[cfg(not(test))]
    data: Data,
    #[cfg(test)]
    pub(crate) data: Data,
    pub revision: u64,
    color_revision: u64,
    committed_colors: std::sync::Arc<colors::ColorDirectory>,
    recovery_failed: bool,
    recovery_attempted: bool,
    metadata_dirty: bool,
    read_model: read_model::ReadModel,
    presence: presence::Presence,
    pub(crate) read_clock: u64,
    pub(crate) instance: String,
    pub(crate) read_revisions: BTreeMap<String, u64>,
    pub changed_conversation: Option<String>,
    max_users: usize,
    max_rooms: usize,
    max_messages: usize,
    media: media::State,
    store: storage::Store,
    pub(crate) bot_index: crate::bots::models::Index,
    bot_budgets: BTreeMap<String, (std::time::Instant, u32)>,
    authorization: authorization::CompiledPolicy,
    pub(crate) push: Option<crate::push::Runtime>,
    push_sessions_by_account: BTreeMap<String, Vec<String>>,
}

impl Engine {
    #[cfg(test)]
    pub(crate) fn test_database(&self) -> database::Handle {
        self.store.db.clone()
    }

    #[cfg(test)]
    #[allow(clippy::unwrap_used)]
    pub(crate) fn test_corrupt_recovery_metadata(&self) {
        self.store
            .db
            .lock()
            .unwrap()
            .execute_batch("UPDATE state SET json='invalid' WHERE id=1")
            .unwrap();
    }
    pub(crate) fn needs_memory_recovery(&self) -> bool {
        self.recovery_failed && !self.recovery_attempted
    }
    pub(crate) fn ensure_memory(&self) -> Result<(), EngineError> {
        if self.recovery_failed {
            return Err(EngineError::RestartRequired(
                "Server state recovery failed; restart the service.".into(),
            ));
        }
        self.store.db.ensure_state()?;
        Ok(())
    }
    #[cfg(test)]
    pub(crate) fn ensure_recovered(&self) -> Result<(), EngineError> {
        self.ensure_memory()?;
        self.store.db.ensure_available()?;
        Ok(())
    }
}

mod changes;
mod objects;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
#[path = "tests/review.rs"]
mod review_tests;
