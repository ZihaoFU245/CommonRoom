//! Validate a committed snapshot outside the engine guard before publishing it.
use super::*;

/// A recovery request can load and validate committed state without an engine guard.
pub(crate) struct MetadataRecovery(database::Handle);

pub(crate) struct RecoveredMetadata {
    stored: StoredMetadata,
    bots: crate::bots::models::Index,
}

impl MetadataRecovery {
    pub(crate) async fn load(self) -> Result<RecoveredMetadata, EngineError> {
        let (snapshot, cursors) = self.0.recovery_snapshot().await?;
        let stored = StoredMetadata::decode(snapshot, cursors)?;
        let bots = crate::bots::models::Index::build(&stored.data);
        Ok(RecoveredMetadata { stored, bots })
    }
}

impl Engine {
    pub(crate) fn begin_memory_recovery(&mut self) -> Option<MetadataRecovery> {
        if !self.needs_memory_recovery() {
            return None;
        }
        self.recovery_attempted = true;
        Some(MetadataRecovery(self.store.db.clone()))
    }
    pub(crate) fn restore_committed_metadata(
        &mut self,
        recovered: RecoveredMetadata,
    ) -> Result<(), EngineError> {
        let mut stored = recovered.stored;
        stored
            .data
            .sessions
            .retain(|_, session| session.expires > now());
        self.history_store().reset_after_recovery()?;
        self.bot_index = recovered.bots;
        self.data = stored.data;
        self.refresh_push_sessions();
        self.authorization = stored.authorization;
        self.store.read_positions = stored.positions;
        self.metadata_dirty = false;
        self.changed_conversation = None;

        self.read_clock = self.read_clock.wrapping_add(1);
        self.read_revisions.clear();
        self.revision = self.revision.wrapping_add(1);
        self.read_model.advance();
        self.advance_colors();
        self.recovery_failed = false;
        self.recovery_attempted = false;
        Ok(())
    }
}
