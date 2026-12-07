//! Owned administrative metadata deltas; preparation restores memory before I/O.
use super::*;
use database::{MetadataOp, MetadataWrite};

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum RoomUpdate {
    Add { username: String },
    Kick { username: String },
    Rename { name: String },
    RemoveAvatar { avatar: String },
    Leave,
    Delete,
}

pub(crate) enum MetadataPreparation {
    Ready(String, Option<Box<PendingMetadata>>),
    Rename(super::accounts::AccountRenameRead),
}

pub(crate) struct PendingMetadata {
    database: database::Handle,
    before: MetadataChange,
    after: MetadataChange,
    operations: Vec<MetadataOp<'static>>,
    audit: Vec<authorization::Audit>,
    authorization: authorization::CompiledPolicy,
    notice: MetadataNotice,
    viewer_metadata: bool,
    removed_rooms: Vec<String>,
    renamed_cursors: Vec<(String, String)>,
    removed_accounts: Vec<(String, String)>,
    renamed_accounts: Vec<(String, String)>,
    removed_cursors: BTreeSet<String>,
}
pub(crate) struct CommittedMetadata(PendingMetadata);

impl PendingMetadata {
    pub(super) fn viewer_metadata(mut self) -> Self {
        self.viewer_metadata = true;
        self
    }

    pub(super) fn room_id(&self, name: &str) -> Option<&str> {
        self.after
            .view()
            .rooms?
            .get(name)
            .map(|room| room.id.as_str())
    }

    pub(super) fn check_invite_expiry(mut self, expires: u64) -> Self {
        self.operations
            .push(MetadataOp::CheckInviteExpiry { expires });
        self
    }

    pub(super) fn account_rename(mut self, old: String, new: String) -> Self {
        self.operations.insert(
            0,
            MetadataOp::RewriteAccount {
                old: old.clone(),
                new: Some(new.clone()),
            },
        );
        self.operations.insert(
            0,
            MetadataOp::RenameAccountCursors {
                old: old.clone(),
                new: new.clone(),
            },
        );
        self.renamed_accounts.push((old, new));
        self
    }

    pub(super) fn account_deletion(
        mut self,
        name: String,
        id: String,
        removed: BTreeSet<String>,
    ) -> Self {
        self.operations.insert(
            0,
            MetadataOp::RewriteAccount {
                old: name.clone(),
                new: None,
            },
        );
        self.operations
            .push(MetadataOp::RemoveAccountCursors { user: name.clone() });
        for conversation in &removed {
            self.operations.push(MetadataOp::RemoveConversationCursors {
                conversation: conversation.clone(),
            });
        }
        self.removed_accounts.push((name, id));
        self.removed_cursors = removed;
        self
    }

    pub(super) fn write(&mut self) -> MetadataWrite<'_> {
        let mut batch = MetadataWrite {
            operations: std::mem::take(&mut self.operations),
        };
        for audit in &self.audit {
            batch.operations.push(MetadataOp::AppendAudit(audit));
        }
        batch
    }
    pub(crate) async fn save(mut self) -> Result<CommittedMetadata, EngineError> {
        let database = self.database.clone();
        database.save_metadata(&self.write()).await?;
        Ok(CommittedMetadata(self))
    }
}
pub(crate) fn native_metadata_command(input: &str) -> bool {
    crate::commands::execution(input) == crate::commands::Execution::Metadata
}
impl Engine {
    pub(crate) fn prepare_room_avatar_completion(
        &mut self,
        actor: &str,
        room_id: &str,
        media: media::Media,
        current: &media::Media,
    ) -> Result<Option<PendingMetadata>, EngineError> {
        self.authorize_avatar_upload(actor, current, Some(room_id))?;
        if media.id != current.id
            || media.uploader != current.uploader
            || media.conversation != current.conversation
            || !media.ready
            || !matches!(
                media.content_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
        {
            return Err("Avatar must be a PNG, JPEG or WebP image.".into());
        }
        if current.ready {
            return Ok(None);
        }
        let name = self
            .data
            .rooms
            .iter()
            .find(|(_, room)| room.id == room_id)
            .map(|(name, _)| name.clone())
            .ok_or_else(|| EngineError::NotFound("Room not found.".into()))?;
        let at = now();
        let media = media.completed_record(at)?;
        let before = MetadataChange::keyed(
            &self.data,
            changes::DirtyKeys {
                rooms: [name.clone()].into(),
                ..Default::default()
            },
        );
        if let Some(room) = self.data.rooms.get_mut(&name) {
            room.avatar = Some(avatars::avatar_path(&media.id));
        }
        let pending = self.capture_metadata(&before, vec![]);
        before.restore(&mut self.data);
        let mut pending = pending?;
        pending.operations.insert(
            0,
            MetadataOp::ReadyRoomAvatar {
                media: Box::new(media),
                at,
            },
        );
        Ok(Some(pending))
    }

    pub(crate) fn prepare_metadata(
        &mut self,
        actor: Option<&str>,
        view: Option<&str>,
        input: &str,
    ) -> Result<MetadataPreparation, EngineError> {
        let routed = crate::commands::route(input);
        let parts = routed.split_whitespace().collect::<Vec<_>>();
        if parts.first() == Some(&"/rename") && parts.get(1) != Some(&"room") {
            return match self.account_rename_read(actor, view, input)? {
                Some(read) => Ok(MetadataPreparation::Rename(read)),
                None => Ok(MetadataPreparation::Ready(
                    "Username unchanged.".into(),
                    None,
                )),
            };
        }
        self.prepare_metadata_command(actor, view, input)
            .map(|(reply, pending)| MetadataPreparation::Ready(reply, pending.map(Box::new)))
    }
    pub(super) fn prepare_metadata_command(
        &mut self,
        actor: Option<&str>,
        view: Option<&str>,
        input: &str,
    ) -> Result<(String, Option<PendingMetadata>), EngineError> {
        if !native_metadata_command(input) {
            return Err("Command requires a different storage operation.".into());
        }
        let routed = crate::commands::route(input);
        let parts = routed.split_whitespace().collect::<Vec<_>>();
        if parts.first() == Some(&"/invite") {
            return self.prepare_invite_command(actor, view, input, &parts);
        }
        if parts.first() == Some(&"/bot") {
            crate::limits::validate_input(input).map_err(EngineError::Invalid)?;
            crate::commands::validate_room_arguments(input).map_err(EngineError::Invalid)?;
            self.require_bot_management(actor, view)?;
            if let [_, "rm", name, "@global"] = parts.as_slice() {
                self.registered_id(name)?;
                self.require_target_command(actor, &authorization::Scope::Server, "/bot")?;
                return self
                    .prepare_account_deletion(actor, name)
                    .map(|(reply, pending)| (reply, Some(pending)));
            }
            return self.prepare_bot_command(actor, view, &parts);
        }
        if parts.starts_with(&["/rm", "user"]) {
            crate::limits::validate_input(input).map_err(EngineError::Invalid)?;
            let command = input.split_whitespace().next().unwrap_or("");
            self.require_command(actor, view, command)?;
            require_len(&parts, 3, "/user delete who")?;
            let scope =
                self.account_target(actor, parts[2], authorization::Action::DeleteAccount)?;
            self.require_target_command(actor, &scope, command)?;
            return self
                .prepare_account_deletion(actor, parts[2])
                .map(|(reply, pending)| (reply, Some(pending)));
        }
        let account_plan = if matches!(parts.as_slice(), ["/user", "set" | "reset", ..]) {
            Some(self.prepare_account_metadata(actor, view, input)?)
        } else {
            None
        };
        let room_plan = if parts.starts_with(&["/rename", "room"]) {
            crate::limits::validate_input(input).map_err(EngineError::Invalid)?;
            crate::commands::validate_room_arguments(input).map_err(EngineError::Invalid)?;
            let command = input.split_whitespace().next().unwrap_or("");
            self.require_command(actor, view, command)?;
            let [_, _, name, new_name] = parts.as_slice() else {
                return Err(EngineError::Invalid(format!(
                    "Usage: {}",
                    crate::commands::RENAME_USAGE
                )));
            };
            self.require_target_command(actor, &self.room_scope(name)?, command)?;
            let Some(plan) = self.room_rename_plan(actor, name, new_name)? else {
                return Ok(("Room name unchanged.".into(), None));
            };
            Some(plan)
        } else {
            None
        };
        let dirty = self.metadata_dirty;
        self.metadata_dirty = false;
        let (reply, before, renamed_cursors) = if let Some(plan) = room_plan {
            let (reply, before, old, new) = self.apply_room_rename(actor, plan);
            (Ok(reply), before, vec![(old, new)])
        } else if let Some(plan) = account_plan {
            let (reply, before) = self.apply_account_metadata(actor, plan);
            (Ok(reply), before, vec![])
        } else {
            let before = self.command_metadata_change(view, &parts);
            (self.apply_metadata(actor, view, input), before, vec![])
        };
        let result = reply.and_then(|reply| {
            self.finish_metadata_preparation(&before, renamed_cursors)
                .map(|pending| (reply, pending))
        });
        before.restore(&mut self.data);
        self.metadata_dirty = dirty;
        result
    }

    pub(crate) fn prepare_contact_pin(
        &mut self,
        user: &str,
        peer: &str,
    ) -> Result<Option<PendingMetadata>, EngineError> {
        use authorization::{Action, Scope};
        let visible = user == peer
            || self.allows(Some(user), &Scope::Server, Action::Directory)
            || self.data.rooms.values().any(|room| {
                let rights = self.effective(Some(user), &Scope::Room(room.id.clone()));
                rights.has(Action::Read)
                    && rights.has(Action::Members)
                    && room.members.contains(peer)
            });
        if !self.active(user) || !self.active(peer) || !visible {
            return Err(EngineError::NotFound("Contact unavailable.".into()));
        }
        let key = private_key(user, peer);
        let scope = self.private_scope(&key);
        self.require(Some(user), &scope, Action::Read)?;
        if !self.data.private.contains_key(&key) {
            self.require(Some(user), &Scope::Server, Action::Direct)?;
        }
        let Scope::Private(id) = scope else {
            return Err(EngineError::Internal("Invalid private scope.".into()));
        };
        let pin_key = format!("pinned.{id}");
        let preferences = self.preferences(user);
        if preferences
            .get(&pin_key)
            .is_some_and(|value| value != "false")
        {
            return Ok(None);
        }
        let position = preferences
            .iter()
            .filter(|(key, value)| key.starts_with("pinned.") && *value != "false")
            .filter_map(|(_, value)| value.parse::<u64>().ok())
            .max()
            .unwrap_or(0)
            .saturating_add(1);
        let before = MetadataChange::keyed(
            &self.data,
            changes::DirtyKeys {
                users: [user.to_owned()].into(),
                private: [key.clone()].into(),
                ..Default::default()
            },
        );
        let result = (|| {
            self.data.private.entry(key).or_insert_with(|| PrivateChat {
                id: id.clone(),
                revision: 0,
            });
            if let Some(pending) = self.prepare_preferences_for(
                user,
                [(pin_key, Some(position.to_string()))].into(),
                false,
                Some(&id),
            )? {
                pending.after.restore(&mut self.data);
            }
            self.capture_metadata(&before, vec![]).map(Some)
        })();
        before.restore(&mut self.data);
        result
    }

    pub(crate) fn prepare_room_update(
        &mut self,
        actor: &str,
        room_id: &str,
        update: RoomUpdate,
    ) -> Result<Option<PendingMetadata>, EngineError> {
        let (room, target) = self
            .data
            .rooms
            .iter()
            .find(|(_, room)| room.id == room_id)
            .ok_or_else(|| EngineError::NotFound("Room not found.".into()))?;
        let room = room.clone();
        let scope = authorization::Scope::Room(room_id.into());
        self.require(Some(actor), &scope, authorization::Action::Read)?;
        if let RoomUpdate::RemoveAvatar { avatar } = &update {
            self.require(Some(actor), &scope, authorization::Action::RoomAvatar)?;
            let Some(current) = &target.avatar else {
                return Ok(None);
            };
            if current != avatar {
                return Err(EngineError::Conflict(
                    "Room avatar changed. Try again.".into(),
                ));
            }
        }
        if matches!(&update, RoomUpdate::Leave) && !target.members.contains(actor) {
            return Ok(None);
        }
        let rename = match &update {
            RoomUpdate::Rename { name } => {
                let Some(plan) = self.room_rename_plan(Some(actor), &room, name)? else {
                    return Ok(None);
                };
                Some(plan)
            }
            _ => None,
        };
        let dirty = self.metadata_dirty;
        self.metadata_dirty = false;
        let (result, before, renamed_cursors) = if let Some(plan) = rename {
            let (_, before, old, new) = self.apply_room_rename(Some(actor), plan);
            (Ok(()), before, vec![(old, new)])
        } else {
            let before = if matches!(&update, RoomUpdate::Delete) {
                self.command_metadata_change(None, &["/rm", "room", &room])
            } else {
                MetadataChange::keyed(
                    &self.data,
                    changes::DirtyKeys {
                        rooms: [room.clone()].into(),
                        ..Default::default()
                    },
                )
            };
            let result = match update {
                RoomUpdate::Add { username } => {
                    self.change_room_member(Some(actor), &room, &username, true)
                }
                RoomUpdate::Kick { username } => {
                    self.change_room_member(Some(actor), &room, &username, false)
                }
                RoomUpdate::Leave => self.leave_room(actor, &room),
                RoomUpdate::Delete => self.delete_room(Some(actor), &room),
                RoomUpdate::RemoveAvatar { .. } => {
                    if let Some(target) = self.data.rooms.get_mut(&room) {
                        target.avatar = None;
                        self.metadata_dirty = true;
                    }
                    Ok(())
                }
                RoomUpdate::Rename { .. } => {
                    Err(EngineError::Internal("Missing room rename plan.".into()))
                }
            };
            (result, before, vec![])
        };
        let result =
            result.and_then(|()| self.finish_metadata_preparation(&before, renamed_cursors));
        before.restore(&mut self.data);
        self.metadata_dirty = dirty;
        result
    }

    fn finish_metadata_preparation(
        &mut self,
        before: &MetadataChange,
        renamed_cursors: Vec<(String, String)>,
    ) -> Result<Option<PendingMetadata>, EngineError> {
        if !self.metadata_dirty {
            return Ok(None);
        }
        if self.data.policy.assignments != before.policy.assignments
            || self.data.policy.grants != before.policy.grants
            || self.data.policy.media_revocations != before.policy.media_revocations
        {
            self.data.policy.revision = before.policy.revision.wrapping_add(1);
        }
        self.capture_metadata(before, renamed_cursors).map(Some)
    }

    pub(super) fn capture_metadata(
        &self,
        before: &MetadataChange,
        renamed_cursors: Vec<(String, String)>,
    ) -> Result<PendingMetadata, EngineError> {
        let authorization =
            authorization::CompiledPolicy::compile(&self.data).map_err(EngineError::unavailable)?;
        let notice = MetadataNotice::between(
            &self.data,
            before.view(),
            &self.authorization,
            &authorization,
        );
        let removed_rooms = before.removed_rooms(&self.data);
        let mut operations = self.metadata_operations(before)?;
        for (old, new) in &renamed_cursors {
            operations.push(MetadataOp::RenameConversationCursors {
                old: old.clone(),
                new: new.clone(),
            });
        }
        for room in &removed_rooms {
            operations.push(MetadataOp::RemoveConversationCursors {
                conversation: format!("room:{room}"),
            });
        }
        let previous_audit = before
            .policy
            .audit
            .iter()
            .map(|event| &event.id)
            .collect::<BTreeSet<_>>();
        let audit = self
            .data
            .policy
            .audit
            .iter()
            .filter(|audit| !previous_audit.contains(&audit.id))
            .cloned()
            .collect();
        let after = before.capture_current(&self.data)?;
        Ok(PendingMetadata {
            database: self.store.db.clone(),
            before: before.clone(),
            after,
            operations,
            audit,
            authorization,
            notice,
            viewer_metadata: false,
            removed_rooms,
            renamed_cursors,
            removed_accounts: vec![],
            renamed_accounts: vec![],
            removed_cursors: BTreeSet::new(),
        })
    }
    pub(crate) fn publish_metadata(
        &mut self,
        committed: CommittedMetadata,
    ) -> Result<(), EngineError> {
        self.publish_metadata_commit(committed.0)
    }

    pub(super) fn publish_metadata_commit(
        &mut self,
        pending: PendingMetadata,
    ) -> Result<(), EngineError> {
        if !pending.before.unchanged(&self.data) {
            self.recovery_failed = true;
            return Err(EngineError::Unavailable(
                "Committed metadata state changed; recovery required, retry shortly.".into(),
            ));
        }
        let profiles = pending.before.profile_changes(&pending.after);
        // Metadata publication never allocates or overwrites the append counter.
        let sequence = self.data.next_sequence;
        pending.after.restore(&mut self.data);
        self.data.next_sequence = sequence;
        for (old, new) in pending.renamed_accounts {
            self.store.read_positions.remove(&new);
            if let Some(positions) = self.store.read_positions.remove(&old) {
                self.store.read_positions.insert(new, positions);
            }
        }
        for (old, new) in pending.renamed_cursors {
            for positions in self.store.read_positions.values_mut() {
                positions.remove(&new);
                if let Some(sequence) = positions.remove(&old) {
                    positions.insert(new.clone(), sequence);
                }
            }
        }
        for room in pending.removed_rooms {
            let key = format!("room:{room}");
            for positions in self.store.read_positions.values_mut() {
                positions.remove(&key);
            }
        }
        for (name, id) in pending.removed_accounts {
            self.read_revisions.remove(&id);
            self.store.read_positions.remove(&name);
        }
        if !pending.removed_cursors.is_empty() {
            for positions in self.store.read_positions.values_mut() {
                positions.retain(|view, _| !pending.removed_cursors.contains(view));
            }
        }

        if pending.viewer_metadata {
            self.finish_viewer_metadata_commit(pending.notice);
            return Ok(());
        }
        self.authorization = pending.authorization;
        self.bot_index = crate::bots::models::Index::build(&self.data);
        self.refresh_push_sessions();
        self.advance_colors();
        match profiles {
            Some(names) => self.finish_profile_commit(pending.notice, names),
            None => self.finish_metadata_commit(pending.notice),
        }
        Ok(())
    }
}
