//! Owned authorized query plan: no engine borrow survives disk I/O or serialization.
use super::*;
use futures_util::{StreamExt as _, stream};
use std::sync::Arc;

#[derive(Clone)]
pub(super) struct Conversation {
    pub(super) view: String,
    pub(super) id: String,
    pub(super) revision: u64,
    pub(super) read: u64,
    pub(super) direct: bool,
}
#[derive(Clone)]
pub(crate) struct SnapshotPlan {
    pub(super) snapshot: Snapshot,
    pub(super) jobs: Vec<Conversation>,
    pub(super) history: Arc<HistoryStore>,
    pub(super) avatars: BTreeMap<String, String>,
    pub(super) display_names: Arc<super::display_names::DisplayNameProjection>,
    pub(super) colors: Option<Arc<super::colors::ColorDirectory>>,
}
impl SnapshotPlan {
    pub(crate) fn prioritize(&mut self, id: &str) {
        if let Some(index) = self.jobs.iter().position(|job| job.id == id) {
            self.jobs[..=index].rotate_right(1);
        }
    }

    /// Restrict an owned browser template to a worker credential's live read
    /// scope. Browser projections remain the canonical shape; unrelated
    /// directories, commands and account-wide authority are removed before
    /// history is loaded.
    pub(crate) fn restrict_to(
        mut self,
        allowed: &BTreeSet<String>,
        can_send: bool,
        can_react: bool,
    ) -> Self {
        self.jobs
            .retain(|conversation| allowed.contains(&conversation.id));
        self.snapshot
            .rooms
            .retain(|room| allowed.contains(&room.id));
        self.snapshot
            .private_access
            .retain(|_, access| allowed.contains(&access.id));
        self.snapshot
            .direct
            .retain(|message| allowed.contains(&message.private_id));
        let views: BTreeSet<String> = self
            .snapshot
            .rooms
            .iter()
            .map(|room| room.name.clone())
            .chain(self.snapshot.private_access.keys().cloned())
            .collect();
        self.snapshot.unread.retain(|view, _| views.contains(view));
        self.snapshot.private_peers.retain(|peer| {
            self.snapshot
                .private_access
                .contains_key(&format!("@direct:{peer}"))
        });
        let mut visible: BTreeSet<String> = std::iter::once(self.snapshot.username.clone())
            .chain(self.snapshot.private_peers.iter().cloned())
            .collect();
        for room in &mut self.snapshot.rooms {
            visible.extend(room.members.iter().cloned());
            visible.extend(room.messages.iter().map(|message| message.from.clone()));
            room.commands
                .retain(|command| matches!(command.name, "/reply" | "/react"));
            room.permissions.retain(|permission| {
                (can_send
                    || !permission.starts_with("w:message.create")
                        && !permission.starts_with("w:message.edit")
                        && !permission.starts_with("w:message.retract")
                        && !permission.starts_with("w:private.create"))
                    && (can_react || permission != "w:message.react")
            });
            if !can_send {
                room.can_mention_all = false;
                room.can_add_members = false;
                room.can_kick_members = false;
                room.can_rename_room = false;
                room.can_delete_room = false;
                room.can_clean_history = false;
            }
        }
        for message in &self.snapshot.direct {
            visible.insert(message.from.clone());
            if let Some(to) = &message.to {
                visible.insert(to.clone());
            }
        }
        for access in self.snapshot.private_access.values_mut() {
            access
                .commands
                .retain(|command| matches!(command.name, "/reply" | "/react"));
            access.permissions.retain(|permission| {
                (can_send
                    || !permission.starts_with("w:message.create")
                        && !permission.starts_with("w:message.edit")
                        && !permission.starts_with("w:message.retract")
                        && !permission.starts_with("w:private.create"))
                    && (can_react || permission != "w:message.react")
            });
        }
        self.snapshot.users.retain(|name| visible.contains(name));
        self.snapshot.online.retain(|name| visible.contains(name));
        self.snapshot
            .avatars
            .retain(|name, _| visible.contains(name));
        self.snapshot
            .display_names
            .retain(|name, _| visible.contains(name));
        self.snapshot
            .colors
            .retain(|name, _| visible.contains(name));
        self.snapshot
            .user_groups
            .retain(|name, _| visible.contains(name));
        self.snapshot.commands.clear();
        self.snapshot.available_rooms.clear();
        self.snapshot.private_commands.clear();
        self.snapshot.private_permissions.clear();
        self.snapshot.preferences.clear();
        self.snapshot.invite_hints.clear();
        self.snapshot.bots.clear();
        self.snapshot.bot_credentials.clear();
        self.snapshot.groups.clear();
        self.snapshot.permissions.clear();
        self.snapshot.admin = false;
        self.snapshot.account_access.permissions.clear();
        self.snapshot.account_access.commands.clear();
        self
    }

    #[cfg(test)]
    pub(crate) fn finish(self) -> Result<(Snapshot, bool), EngineError> {
        database::block_on_storage(self.finish_async())?
    }
    pub(crate) async fn finish_async(mut self) -> Result<(Snapshot, bool), EngineError> {
        let mut complete = true;
        let mut tail_budget = 1000usize;
        let mut byte_budget = 4 * 1024 * 1024usize;
        let room_indices: BTreeMap<_, _> = self
            .snapshot
            .rooms
            .iter()
            .enumerate()
            .map(|(index, room)| (room.id.clone(), index))
            .collect();
        let requests: Vec<_> = self
            .jobs
            .iter()
            .map(|c| (c.id.as_str(), c.read, c.revision))
            .collect();
        let unreads = self
            .history
            .unread_batch_async(&self.snapshot.username, &requests)
            .await?;
        // A successful unread projection with no latest sequence proves that
        // this revision has no tail. If unread failed, still try to read history.
        let needs_page = |unread: &Result<Unread, EngineError>| !matches!(unread, Ok(unread) if unread.through == 0);
        let history = &self.history;
        let page_jobs: Vec<_> = self
            .jobs
            .iter()
            .zip(&unreads)
            .filter(|(_, unread)| needs_page(unread))
            .map(|(conversation, _)| async move {
                history
                    .page_checked_async(
                        &conversation.id,
                        conversation.revision,
                        HistoryRange {
                            limit: Some(VISIBLE_HISTORY),
                            ..Default::default()
                        },
                        "",
                    )
                    .await
            })
            .collect();
        let pages = stream::iter(page_jobs).buffered(4);
        futures_util::pin_mut!(pages);
        for (conversation, unread) in self.jobs.iter().zip(&unreads) {
            if tail_budget > 0 && byte_budget > 0 && needs_page(unread) {
                match pages
                    .next()
                    .await
                    .ok_or_else(|| EngineError::Internal("Missing snapshot page.".into()))?
                {
                    Ok(page) => {
                        let messages = page
                            .messages
                            .bounded_tail(&mut tail_budget, &mut byte_budget);
                        if conversation.direct {
                            self.snapshot.direct.extend(messages.iter().cloned());
                        } else if let Some(index) = room_indices.get(&conversation.id) {
                            self.snapshot.rooms[*index].messages = messages;
                        }
                    }
                    Err(_) => {
                        tracing::warn!(conversation_id=%conversation.id,"Conversation history unavailable; snapshot tail omitted.");
                        complete = false;
                    }
                }
            }
            match unread {
                Ok(unread) => {
                    self.snapshot
                        .unread
                        .insert(conversation.view.clone(), unread.clone());
                }
                Err(_) => {
                    tracing::warn!(conversation_id=%conversation.id,"Conversation unread data unavailable; snapshot entry omitted.");
                    complete = false;
                }
            }
        }
        self.snapshot.direct.sort_by_key(|message| message.sequence);
        self.history.ensure_available_async().await?;
        let mut visible: BTreeSet<&str> = self
            .snapshot
            .users
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(self.snapshot.username.as_str()))
            .chain(self.snapshot.private_peers.iter().map(String::as_str))
            .chain(
                self.snapshot
                    .direct
                    .iter()
                    .map(|message| message.from.as_str()),
            )
            .collect();
        let mut room_message_names = Vec::new();
        // A room override also reveals room access, so it is limited to names
        // this room already discloses: visible members, tail authors and the viewer.
        for room in &mut self.snapshot.rooms {
            visible.extend(room.members.iter().map(String::as_str));
            visible.extend(room.messages.iter().map(|message| message.from.as_str()));
            let names = super::colors::message_names(&room.messages);
            room_message_names.extend(names.iter().copied());
            let visible_name = |name: &String| {
                *name == self.snapshot.username
                    || room.members.contains(name)
                    || names.contains(name.as_str())
            };
            room.display_names = self
                .display_names
                .directory
                .rooms
                .get(&room.id)
                .into_iter()
                .flatten()
                .filter(|(name, _)| visible_name(name))
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect();
            let Some(overrides) = self
                .colors
                .as_ref()
                .and_then(|colors| colors.rooms.get(&room.id))
            else {
                continue;
            };
            room.colors = overrides
                .iter()
                .filter(|(name, _)| visible_name(name))
                .map(|(name, color)| (name.clone(), color.clone()))
                .collect();
        }
        self.snapshot
            .user_groups
            .retain(|name, _| visible.contains(name.as_str()));
        self.snapshot.avatars = self
            .avatars
            .into_iter()
            .filter(|(name, _)| visible.contains(name.as_str()))
            .collect();
        visible.extend(super::colors::message_names(&self.snapshot.direct));
        visible.extend(room_message_names);
        self.snapshot.display_names = self
            .display_names
            .directory
            .global
            .iter()
            .filter(|(name, _)| visible.contains(name.as_str()))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        if let Some(colors) = &self.colors {
            self.snapshot.colors = colors
                .global
                .iter()
                .filter(|(name, _)| visible.contains(name.as_str()))
                .map(|(name, color)| (name.clone(), color.clone()))
                .collect();
        }
        Ok((self.snapshot, complete))
    }
}

/// A conversation notification owns its authorization result and read coordinates.
pub(crate) struct ConversationPlan {
    pub(super) display_names: Arc<super::display_names::DisplayNameProjection>,
    pub(super) colors: Option<(Arc<super::colors::ColorDirectory>, String)>,
    pub(super) user: String,
    pub(super) conversation: Conversation,
    pub(super) history: Arc<HistoryStore>,
}
#[derive(serde::Serialize)]
pub(crate) struct ConversationFrame {
    kind: &'static str,
    view: String,
    id: String,
    messages: history::MessagePage,
    unread: Unread,
    message_display_names: super::display_names::MessageDisplayNames,
    #[serde(skip_serializing_if = "Option::is_none")]
    name_colors: Option<super::colors::MessageColors>,
}
impl ConversationPlan {
    pub(crate) fn id(&self) -> &str {
        &self.conversation.id
    }
    #[cfg(test)]
    pub(crate) fn finish(self) -> Result<serde_json::Value, EngineError> {
        let frame = database::block_on_storage(self.finish_async())??;
        Ok(serde_json::to_value(frame)?)
    }
    pub(crate) async fn finish_async(self) -> Result<ConversationFrame, EngineError> {
        let job = self.conversation;
        let page = self
            .history
            .page_checked_async(
                &job.id,
                job.revision,
                HistoryRange {
                    limit: Some(VISIBLE_HISTORY),
                    ..Default::default()
                },
                &job.view,
            )
            .await?;
        let unread = self
            .history
            .unread_batch_async(&self.user, &[(&job.id, job.read, job.revision)])
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| EngineError::Internal("Missing unread result.".into()))??;
        let names = super::colors::message_names(&page.messages);
        let message_display_names = self.display_names.for_names(&job.id, &names);
        let name_colors = self
            .colors
            .map(|(colors, version)| colors.for_names(version, &job.id, &names));
        Ok(ConversationFrame {
            kind: "conversation",
            view: job.view,
            id: job.id,
            messages: page.messages,
            unread,
            message_display_names,
            name_colors,
        })
    }
}
pub(crate) struct UnreadPlan {
    pub(super) user: String,
    pub(super) conversations: Vec<Conversation>,
    pub(super) history: Arc<HistoryStore>,
}
impl UnreadPlan {
    pub(crate) fn ids(&self) -> impl Iterator<Item = &str> {
        self.conversations.iter().map(|job| job.id.as_str())
    }
    #[cfg(test)]
    pub(crate) fn finish(self) -> Result<BTreeMap<String, Unread>, EngineError> {
        database::block_on_storage(self.finish_async())?
    }
    pub(crate) async fn finish_async(self) -> Result<BTreeMap<String, Unread>, EngineError> {
        let mut unread = BTreeMap::new();
        let requests: Vec<_> = self
            .conversations
            .iter()
            .map(|c| (c.id.as_str(), c.read, c.revision))
            .collect();
        let results = self
            .history
            .unread_batch_async(&self.user, &requests)
            .await?;
        for (job, result) in self.conversations.into_iter().zip(results) {
            unread.insert(job.view, result?);
        }
        self.history.ensure_available_async().await?;
        Ok(unread)
    }
}
