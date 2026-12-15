use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crate::api::types::{MediaInfo, Message, Snapshot};
use crate::error::{Error, Result};
use crate::fs::tree::{
    AccountFile, LaunchKind, MessageFile, Node, NodeKind, RoomFile, Scope, SettingFile,
    SettingKind, Tree,
};
use crate::fs::{ChatFs, paths};
use crate::naming;

impl ChatFs {
    pub async fn ensure_root(&self) -> Result<()> {
        let snapshot = match self.snapshot() {
            Some(snapshot) => snapshot,
            None => match self.refresh_snapshot().await {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    // The static root (README, chatctl, sockets) must stay
                    // usable while the server is unreachable.
                    tracing::warn!(%error, "room index unavailable");
                    return Ok(());
                }
            },
        };
        let mut tree = self.tree_write();
        let mut room_names = self
            .inner
            .room_names
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let stale: Vec<_> = tree
            .room_roots()
            .filter(|(id, ino)| {
                let Some(conversation) = snapshot.conversation(id) else {
                    return true;
                };
                let expected_parent = if conversation.is_direct() {
                    paths::DIRECT
                } else {
                    paths::ROOT
                };
                room_names.get(*id) != Some(&snapshot.conversation_name(id))
                    || tree.node(**ino).map(|node| node.parent) != Some(expected_parent)
            })
            .map(|(id, ino)| (id.clone(), *ino))
            .collect();
        for (id, ino) in stale {
            tree.remove_subtree(ino);
            tree.remove_room_root(&id);
            room_names.remove(&id);
        }
        for conversation in &snapshot.conversations {
            if tree.room_root(&conversation.id).is_some() {
                continue;
            }
            let display = snapshot.conversation_name(&conversation.id);
            let parent = if conversation.is_direct() {
                paths::DIRECT
            } else {
                paths::ROOT
            };
            let mut used = names(&tree, parent);
            let name = naming::unique_name(&display, &conversation.id, &mut used);
            let ino = tree.ensure_child(parent, &name, NodeKind::Room(conversation.id.clone()));
            tree.set_room_root(&conversation.id, ino);
            room_names.insert(conversation.id.clone(), display);
        }
        Ok(())
    }

    pub async fn ensure_children(&self, ino: u64, node: &Node) -> Result<()> {
        self.require_session()?;
        if let Some(conversation) = node.kind.conversation_id() {
            self.require_conversation_read(conversation)?;
        }
        match &node.kind {
            NodeKind::Root | NodeKind::Direct => self.ensure_root().await,
            NodeKind::Accounts => self.ensure_accounts().await,
            NodeKind::Account(account) => self.ensure_account_children(ino, account),
            NodeKind::RoomSettings(conversation_id) => {
                self.ensure_room_settings(ino, conversation_id)
            }
            NodeKind::SettingGroup { scope, kind } => {
                self.ensure_setting_children(ino, scope.clone(), *kind)
            }
            NodeKind::Settings => self.ensure_global_settings(),
            NodeKind::Commands(scope) => self.ensure_commands(ino, scope.as_deref()).await,
            NodeKind::Room(conversation) => self.ensure_room(ino, conversation).await,
            NodeKind::Setting { .. } => Ok(()),
            NodeKind::Attachments(conversation) => self.ensure_attachments(ino, conversation).await,
            NodeKind::Messages(conversation) => self.ensure_messages(ino, conversation).await,
            NodeKind::Author {
                conversation,
                author,
                author_id,
            } => {
                self.ensure_author(ino, conversation, author, author_id)
                    .await
            }
            NodeKind::Message {
                conversation,
                message_id,
                ..
            } => self.ensure_message(ino, conversation, message_id).await,
            NodeKind::MessageAttachments {
                conversation,
                message_id,
            } => {
                self.ensure_message_attachments(ino, conversation, message_id)
                    .await
            }
            _ => Ok(()),
        }
    }

    pub async fn ensure_room(&self, room_ino: u64, conversation_id: &str) -> Result<()> {
        let Some(conversation) = self.conversation(conversation_id) else {
            return Err(Error::not_found(format!(
                "conversation `{conversation_id}` disappeared"
            )));
        };
        let room = self.room_view(conversation_id);
        let is_member = room.as_ref().is_some_and(|room| room.is_member);
        let mut tree = self.tree_write();
        prune_named(
            &mut tree,
            room_ino,
            "settings",
            !conversation.is_direct() && is_member,
        );
        tree.ensure_child(
            room_ino,
            "read",
            NodeKind::Launcher {
                kind: LaunchKind::Read,
                conversation: Some(conversation_id.to_owned()),
                message_id: None,
            },
        );
        tree.ensure_child(
            room_ino,
            "info",
            NodeKind::RoomFile {
                conversation: conversation_id.to_owned(),
                file: RoomFile::Info,
            },
        );
        tree.ensure_child(
            room_ino,
            "members",
            NodeKind::RoomFile {
                conversation: conversation_id.to_owned(),
                file: RoomFile::Members,
            },
        );
        tree.ensure_child(
            room_ino,
            "recent",
            NodeKind::RoomFile {
                conversation: conversation_id.to_owned(),
                file: RoomFile::Recent,
            },
        );
        tree.ensure_child(
            room_ino,
            "mentions",
            NodeKind::RoomFile {
                conversation: conversation_id.to_owned(),
                file: RoomFile::Mentions,
            },
        );
        tree.ensure_child(
            room_ino,
            "messages",
            NodeKind::Messages(conversation_id.to_owned()),
        );
        tree.ensure_child(
            room_ino,
            "attachments",
            NodeKind::Attachments(conversation_id.to_owned()),
        );
        tree.ensure_child(
            room_ino,
            "commands",
            NodeKind::Commands(Some(conversation_id.to_owned())),
        );
        if !conversation.is_direct() && is_member {
            tree.ensure_child(
                room_ino,
                "settings",
                NodeKind::RoomSettings(conversation_id.to_owned()),
            );
        }
        for (name, kind, allowed) in [
            ("send", LaunchKind::Send, conversation.permissions.send),
            ("reply", LaunchKind::Reply, conversation.permissions.reply),
            (
                "upload",
                LaunchKind::Upload,
                self.can_upload(conversation_id),
            ),
        ] {
            if allowed {
                tree.ensure_child(
                    room_ino,
                    name,
                    NodeKind::Launcher {
                        kind,
                        conversation: Some(conversation_id.to_owned()),
                        message_id: None,
                    },
                );
            } else {
                prune_named(&mut tree, room_ino, name, false);
            }
        }
        Ok(())
    }

    fn ensure_global_settings(&self) -> Result<()> {
        let mut tree = self.tree_write();
        for kind in [SettingKind::Color, SettingKind::DisplayName] {
            let name = match kind {
                SettingKind::Color => "color",
                SettingKind::DisplayName => "display-name",
            };
            tree.ensure_child(
                paths::SETTINGS,
                name,
                NodeKind::SettingGroup {
                    scope: Scope::Global,
                    kind,
                },
            );
        }
        Ok(())
    }

    fn ensure_room_settings(&self, parent: u64, conversation_id: &str) -> Result<()> {
        let mut tree = self.tree_write();
        for kind in [SettingKind::Color, SettingKind::DisplayName] {
            let name = match kind {
                SettingKind::Color => "color",
                SettingKind::DisplayName => "display-name",
            };
            tree.ensure_child(
                parent,
                name,
                NodeKind::SettingGroup {
                    scope: Scope::Room(conversation_id.to_owned()),
                    kind,
                },
            );
        }
        Ok(())
    }

    fn ensure_setting_children(&self, parent: u64, scope: Scope, kind: SettingKind) -> Result<()> {
        let mut tree = self.tree_write();
        for file in [SettingFile::Options, SettingFile::Value] {
            let name = match file {
                SettingFile::Options => "options",
                SettingFile::Value => "value",
            };
            tree.ensure_child(
                parent,
                name,
                NodeKind::Setting {
                    scope: scope.clone(),
                    kind,
                    file,
                },
            );
        }
        Ok(())
    }

    async fn ensure_accounts(&self) -> Result<()> {
        let snapshot = match self.snapshot() {
            Some(snapshot) => snapshot,
            None => match self.refresh_snapshot().await {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    // The static root (README, chatctl, sockets) must stay
                    // usable while the server is unreachable.
                    tracing::warn!(%error, "room index unavailable");
                    return Ok(());
                }
            },
        };
        let mut accounts: Vec<String> = snapshot.users.clone();
        if !snapshot.username.is_empty() {
            accounts.push(snapshot.username.clone());
        }
        accounts.sort();
        accounts.dedup();
        let mut tree = self.tree_write();
        for account in accounts {
            if account.trim().is_empty() {
                continue;
            }
            let existing = tree
                .children_of(paths::ACCOUNTS)
                .into_iter()
                .find(|node| matches!(&node.kind, NodeKind::Account(value) if value == &account))
                .map(|node| node.ino);
            if existing.is_some() {
                continue;
            }
            let mut used = names(&tree, paths::ACCOUNTS);
            let name = naming::unique_name(&account, &account, &mut used);
            tree.ensure_child(paths::ACCOUNTS, &name, NodeKind::Account(account));
        }
        Ok(())
    }

    fn ensure_account_children(&self, parent: u64, account: &str) -> Result<()> {
        let mut tree = self.tree_write();
        tree.ensure_child(
            parent,
            "profile",
            NodeKind::AccountFile {
                account: account.to_owned(),
                file: AccountFile::Profile,
            },
        );
        tree.ensure_child(
            parent,
            "presence",
            NodeKind::AccountFile {
                account: account.to_owned(),
                file: AccountFile::Presence,
            },
        );
        Ok(())
    }

    async fn ensure_commands(&self, parent: u64, scope: Option<&str>) -> Result<()> {
        let Some((snapshot, refresh)) = self.command_refresh(parent) else {
            return Ok(());
        };
        let mut refresh_at = refresh.lock().await;
        if Instant::now() < *refresh_at
            || !self
                .snapshot()
                .is_some_and(|current| std::sync::Arc::ptr_eq(&current, &snapshot))
        {
            return Ok(());
        }
        let commands = if self.has_operation("commands") && self.has_operation("read") {
            match self.inner.api.commands(scope).await {
                Ok(commands) => commands,
                Err(
                    Error::Http {
                        status: 401 | 403 | 404,
                        ..
                    }
                    | Error::Forbidden(_),
                ) => Vec::new(),
                Err(error) => {
                    tracing::warn!(%error, "server command catalogue unavailable");
                    *refresh_at = Instant::now() + Duration::from_secs(1);
                    return Ok(());
                }
            }
        } else {
            Vec::new()
        };
        let entries = commands
            .into_iter()
            .filter_map(|command| {
                let name = naming::command_entry_name(&command.name);
                (!name.is_empty()).then_some((name, command.name))
            })
            .collect::<BTreeMap<_, _>>();
        let mut tree = self.tree_write();
        if tree.node(parent).is_none() {
            return Ok(());
        }
        let current = self
            .inner
            .snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !current
            .as_ref()
            .is_some_and(|current| std::sync::Arc::ptr_eq(current, &snapshot))
        {
            return Ok(());
        }
        let stale: Vec<_> = tree
            .children_of(parent)
            .into_iter()
            .filter(|node| !entries.contains_key(&node.name))
            .map(|node| node.ino)
            .collect();
        for ino in stale {
            tree.remove_subtree(ino);
        }
        for (name, command) in entries {
            tree.ensure_child(
                parent,
                &name,
                NodeKind::Launcher {
                    kind: LaunchKind::Native(command),
                    conversation: scope.map(str::to_owned),
                    message_id: None,
                },
            );
        }
        *refresh_at = Instant::now() + self.config().metadata_ttl;
        Ok(())
    }

    /// Reconcile the part of the tree covered by a live history response.
    /// Keep surviving inodes because the kernel can still have lookups cached.
    pub(crate) fn prune_message_entries(
        &self,
        conversation_id: &str,
        messages: &[Message],
        has_before: bool,
    ) {
        let visible: std::collections::HashSet<_> =
            messages.iter().map(|message| &message.id).collect();
        let oldest = messages.iter().map(|message| message.sequence).min();
        let mut tree = self.tree_write();
        let Some(parent) = tree
            .room_root(conversation_id)
            .and_then(|room| tree.child(room, "messages"))
        else {
            return;
        };
        let stale: Vec<_> = tree
            .children_of(parent.ino)
            .into_iter()
            .flat_map(|author| tree.children_of(author.ino))
            .filter_map(|node| match &node.kind {
                NodeKind::Message { message_id, .. }
                    if !visible.contains(message_id)
                        && (!has_before
                            || oldest
                                .is_some_and(|first| node.sort_key.unsigned_abs() >= first)) =>
                {
                    Some(node.ino)
                }
                _ => None,
            })
            .collect();
        for ino in stale {
            tree.remove_subtree(ino);
        }
    }

    async fn ensure_messages(&self, parent: u64, conversation_id: &str) -> Result<()> {
        let tail = self.ensure_tail(conversation_id).await?;
        let mut messages = tail.messages;
        messages.sort_by(|left, right| {
            right
                .sequence
                .cmp(&left.sequence)
                .then_with(|| right.id.cmp(&left.id))
        });
        let mut tree = self.tree_write();
        for message in &messages {
            self.insert_message_nodes(&mut tree, parent, conversation_id, message);
        }
        Ok(())
    }

    /// Load enough older history that `offset` can be served by a directory
    /// listing, without making the common `ls` of the tail fetch the archive.
    pub async fn ensure_messages_page(
        &self,
        parent: u64,
        conversation_id: &str,
        offset: u64,
    ) -> Result<()> {
        self.ensure_messages(parent, conversation_id).await?;
        for _ in 0..4 {
            let has_before = {
                let tail = self.room_state(conversation_id);
                let guard = tail.lock().await;
                guard.tail.as_ref().is_some_and(|tail| tail.has_before)
            };
            let entries = {
                let tree = self.tree_snapshot();
                u64::try_from(tree.children_of(parent).len())
                    .unwrap_or(u64::MAX)
                    .saturating_add(2)
            };
            if offset < entries || !has_before {
                break;
            }
            if !self.fetch_older(conversation_id).await? {
                break;
            }
            self.ensure_messages(parent, conversation_id).await?;
        }
        Ok(())
    }

    /// Extend a message listing until `wanted` appears or the archive ends.
    /// Used by `lookup` for a path that is older than the current tail.
    pub async fn extend_messages(
        &self,
        parent: u64,
        conversation_id: &str,
        wanted: &str,
    ) -> Result<bool> {
        for round in 0..5 {
            self.ensure_messages(parent, conversation_id).await?;
            if self.tree_snapshot().child(parent, wanted).is_some() {
                return Ok(true);
            }
            if round == 4 || !self.fetch_older(conversation_id).await? {
                break;
            }
        }
        Ok(false)
    }

    /// Materialize a specific message referenced directly by path.
    pub async fn ensure_message_child(
        &self,
        parent: u64,
        conversation_id: &str,
        message_id: &str,
    ) -> Result<()> {
        let message = self.message_by_id(conversation_id, message_id).await?;
        let mut tree = self.tree_write();
        let author_id = if message.author_id.is_empty() {
            message.author()
        } else {
            &message.author_id
        };
        let matching_author = tree.node(parent).is_some_and(|node| {
            matches!(
                &node.kind,
                NodeKind::Author { author_id: id, conversation, .. }
                    if id == author_id && conversation == conversation_id
            )
        });
        if !matching_author {
            return Err(Error::not_found(
                "message is not in this author's directory",
            ));
        }
        Self::insert_author_message(&mut tree, parent, conversation_id, &message);
        Ok(())
    }

    async fn ensure_author(
        &self,
        parent: u64,
        conversation_id: &str,
        author: &str,
        author_id: &str,
    ) -> Result<()> {
        let tail = self.ensure_tail(conversation_id).await?;
        let mut messages: Vec<&Message> = tail.messages.iter().collect();
        messages.sort_by(|left, right| {
            right
                .sequence
                .cmp(&left.sequence)
                .then_with(|| right.id.cmp(&left.id))
        });
        let depth = self
            .conversation_path(conversation_id)
            .map(|path| path.trim_start_matches('/').split('/').count() + 2)
            .unwrap_or(3);
        let target = format!(
            "{}accounts/{}",
            "../".repeat(depth),
            naming::encode_component(author)
        );
        let mut tree = self.tree_write();
        tree.ensure_child(
            parent,
            ".author-id",
            NodeKind::AuthorLink {
                account: author.to_owned(),
                target,
            },
        );
        for message in messages {
            let message_author_id = if message.author_id.is_empty() {
                message.author()
            } else {
                message.author_id.as_str()
            };
            if message.author() != author && message_author_id != author_id {
                continue;
            }
            Self::insert_author_message(&mut tree, parent, conversation_id, message);
        }
        Ok(())
    }

    pub(crate) fn insert_message_nodes(
        &self,
        tree: &mut Tree,
        parent: u64,
        conversation_id: &str,
        message: &Message,
    ) {
        let author = message.author();
        let author_id = if message.author_id.is_empty() {
            author
        } else {
            message.author_id.as_str()
        };
        let existing_author = tree
            .children_of(parent)
            .into_iter()
            .find(|node| {
                matches!(&node.kind, NodeKind::Author { author_id: value, .. } if value == author_id)
            })
            .map(|node| node.ino);
        let author_ino = match existing_author {
            Some(ino) => ino,
            None => {
                let mut used = names(tree, parent);
                let name = naming::unique_name(author, author_id, &mut used);
                tree.ensure_child(
                    parent,
                    &name,
                    NodeKind::Author {
                        conversation: conversation_id.to_owned(),
                        author: author.to_owned(),
                        author_id: author_id.to_owned(),
                    },
                )
            }
        };
        let key = -i64::try_from(message.sequence).unwrap_or(i64::MAX);
        let current = tree.node(author_ino).map_or(0, |node| node.sort_key);
        tree.set_sort_key(author_ino, current.min(key).min(0));
        Self::insert_author_message(tree, author_ino, conversation_id, message);
    }

    fn insert_author_message(
        tree: &mut Tree,
        author_ino: u64,
        conversation_id: &str,
        message: &Message,
    ) {
        if tree.children_of(author_ino).into_iter().any(|node| {
            matches!(&node.kind, NodeKind::Message { message_id: value, .. } if value == &message.id)
        }) {
            return;
        }
        let mut used = names(tree, author_ino);
        let name = naming::unique_name(&message.id, &message.id, &mut used);
        let ino = tree.ensure_child(
            author_ino,
            &name,
            NodeKind::Message {
                conversation: conversation_id.to_owned(),
                author: message.author().to_owned(),
                message_id: message.id.clone(),
            },
        );
        tree.set_sort_key(ino, -i64::try_from(message.sequence).unwrap_or(i64::MAX));
    }

    /// Insert one message into an already materialized `messages/` directory.
    pub(crate) fn index_message(&self, conversation_id: &str, message: &Message) {
        let tree = self.tree_snapshot();
        let Some(room) = tree.room_root(conversation_id) else {
            return;
        };
        drop(tree);
        let mut tree = self.tree_write();
        let parent = tree.ensure_child(
            room,
            "messages",
            NodeKind::Messages(conversation_id.to_owned()),
        );
        self.insert_message_nodes(&mut tree, parent, conversation_id, message);
    }

    async fn ensure_message(
        &self,
        parent: u64,
        conversation_id: &str,
        message_id: &str,
    ) -> Result<()> {
        let message = self.message_by_id(conversation_id, message_id).await?;
        let can_edit = self.can_modify_message(&message, "edit", conversation_id);
        let can_delete = self.can_modify_message(&message, "delete", conversation_id);
        let mut tree = self.tree_write();
        for (name, file) in [
            ("body", MessageFile::Body),
            ("info", MessageFile::Info),
            ("reactions", MessageFile::Reactions),
        ] {
            tree.ensure_child(
                parent,
                name,
                NodeKind::MessageFile {
                    conversation: conversation_id.to_owned(),
                    message_id: message_id.to_owned(),
                    file,
                    author_id: message.author_id.clone(),
                    author: message.author().to_owned(),
                },
            );
        }
        tree.ensure_child(
            parent,
            "attachments",
            NodeKind::MessageAttachments {
                conversation: conversation_id.to_owned(),
                message_id: message_id.to_owned(),
            },
        );
        let launchers = [
            (
                "reply",
                LaunchKind::Reply,
                self.room_permission(conversation_id, "reply"),
            ),
            (
                "react",
                LaunchKind::React,
                self.room_permission(conversation_id, "react"),
            ),
            ("edit", LaunchKind::Edit, can_edit),
            ("delete", LaunchKind::Delete, can_delete),
        ];
        for (name, kind, allowed) in launchers {
            if allowed {
                tree.ensure_child(
                    parent,
                    name,
                    NodeKind::Launcher {
                        kind,
                        conversation: Some(conversation_id.to_owned()),
                        message_id: Some(message_id.to_owned()),
                    },
                );
            } else if let Some(ino) = tree.child(parent, name).map(|node| node.ino) {
                tree.remove_subtree(ino);
            }
        }
        Ok(())
    }

    async fn ensure_message_attachments(
        &self,
        parent: u64,
        conversation_id: &str,
        message_id: &str,
    ) -> Result<()> {
        let message = self.message_by_id(conversation_id, message_id).await?;
        let references = naming::media_references(&message.text);
        let mut infos: Vec<MediaInfo> = Vec::new();
        for reference in references {
            if let Ok(info) = self.media_info(&reference.id).await {
                infos.push(info);
            } else {
                infos.push(MediaInfo {
                    media_id: reference.id.clone(),
                    filename: format!("{}.file", reference.id),
                    ..MediaInfo::default()
                });
            }
        }
        // The message view is a symlink into the room's canonical attachment
        // listing, so a file is downloaded and named consistently from either
        // path. Keep a real read-only file as a fallback when the share is not
        // listed (expired or owner-only).
        let mut canonical: BTreeMap<String, String> = BTreeMap::new();
        let room_attachments = {
            let tree = self.tree_snapshot();
            tree.room_root(conversation_id)
                .and_then(|room_root| tree.child(room_root, "attachments"))
                .map(|node| node.ino)
        };
        if let Some(attachments) = room_attachments {
            if let Err(error) = self.ensure_attachments(attachments, conversation_id).await {
                tracing::debug!(%error, "room attachment listing unavailable");
            }
            let tree = self.tree_snapshot();
            for node in tree.children_of(attachments) {
                if let NodeKind::Attachment { media_id, .. } = &node.kind {
                    canonical.insert(media_id.clone(), node.name.clone());
                }
            }
        }
        let mut tree = self.tree_write();
        for info in infos {
            let existing = tree.children_of(parent).into_iter().any(|node| {
                matches!(
                    &node.kind,
                    NodeKind::MessageAttachment { media_id, .. }
                        | NodeKind::MessageAttachmentLink { media_id, .. }
                        if media_id == &info.media_id
                )
            });
            if existing {
                continue;
            }
            let mut used = names(&tree, parent);
            let filename = naming::unique_name(
                &naming::attachment_entry_name(&info),
                &info.media_id,
                &mut used,
            );
            let kind = match canonical.get(&info.media_id) {
                Some(target) => NodeKind::MessageAttachmentLink {
                    conversation: conversation_id.to_owned(),
                    message_id: message_id.to_owned(),
                    media_id: info.media_id.clone(),
                    target: format!("../../../../attachments/{target}"),
                },
                None => NodeKind::MessageAttachment {
                    conversation: conversation_id.to_owned(),
                    message_id: message_id.to_owned(),
                    media_id: info.media_id.clone(),
                    filename: filename.clone(),
                },
            };
            tree.ensure_child(parent, &filename, kind);
        }
        Ok(())
    }

    async fn ensure_attachments(&self, parent: u64, conversation_id: &str) -> Result<()> {
        let conversation = self
            .conversation(conversation_id)
            .ok_or_else(|| Error::not_found("conversation is not visible"))?;
        let mut cursor = None;
        for _ in 0..64 {
            let page = self
                .inner
                .api
                .attachments(&conversation.view, cursor.as_deref(), 100)
                .await?;
            let mut tree = self.tree_write();
            for share in page.items {
                if share.media_id.is_empty() {
                    continue;
                }
                self.media_cache_put(MediaInfo {
                    media_id: share.media_id.clone(),
                    content_type: share.content_type.clone(),
                    size: share.size,
                    filename: share.filename.clone(),
                    expires: share.expires_at,
                    ..MediaInfo::default()
                });
                let existing = tree
                    .children_of(parent)
                    .into_iter()
                    .any(|node| matches!(&node.kind, NodeKind::Attachment { media_id, .. } if media_id == &share.media_id));
                if existing {
                    continue;
                }
                let mut used = names(&tree, parent);
                let filename = naming::unique_name(
                    &naming::attachment_entry_from_share(&share),
                    &share.media_id,
                    &mut used,
                );
                tree.ensure_child(
                    parent,
                    &filename,
                    NodeKind::Attachment {
                        conversation: conversation_id.to_owned(),
                        media_id: share.media_id,
                        filename: filename.clone(),
                    },
                );
            }
            cursor = page.next_cursor.filter(|value| !value.is_empty());
            if cursor.is_none() {
                break;
            }
        }
        Ok(())
    }

    pub fn message_dir(&self, conversation_id: &str, message_id: &str) -> Option<u64> {
        let tree = self.tree_snapshot();
        let room = tree.room_root(conversation_id)?;
        let messages = tree.child(room, "messages")?.ino;
        for author in tree.children_of(messages) {
            for node in tree.children_of(author.ino) {
                if matches!(&node.kind, NodeKind::Message { message_id: value, .. } if value == message_id)
                {
                    return Some(node.ino);
                }
            }
        }
        None
    }

    pub fn message_attachments_dir(&self, conversation_id: &str, message_id: &str) -> Option<u64> {
        let message = self.message_dir(conversation_id, message_id)?;
        let tree = self.tree_snapshot();
        tree.child(message, "attachments").map(|node| node.ino)
    }

    pub fn message_file_dir(&self, conversation_id: &str, message_id: &str) -> Option<u64> {
        self.message_dir(conversation_id, message_id)
    }

    pub fn room_dir(&self, conversation_id: &str) -> Option<u64> {
        self.tree_write().room_root(conversation_id)
    }

    pub fn room_permission(&self, conversation_id: &str, operation: &str) -> bool {
        let Some(conversation) = self.conversation(conversation_id) else {
            return false;
        };
        match operation {
            "reply" => conversation.permissions.reply,
            "react" => conversation.permissions.react,
            "send" => conversation.permissions.send,
            _ => false,
        }
    }

    pub fn can_upload(&self, conversation_id: &str) -> bool {
        if !self.has_operation("read")
            || !self.has_operation("send")
            || !self.has_operation("media_upload")
        {
            return false;
        }
        let Some(conversation) = self.conversation(conversation_id) else {
            return false;
        };
        if !conversation.permissions.send {
            return false;
        }
        let Some(snapshot) = self.snapshot() else {
            return false;
        };
        let grants = if let Some(room) = snapshot.room(conversation_id) {
            &room.permissions
        } else if let Some(access) = snapshot
            .private_access
            .values()
            .find(|access| access.id == conversation_id)
        {
            &access.permissions
        } else {
            return false;
        };
        grants.iter().any(|grant| grant == "w:media.upload")
    }

    pub fn can_modify_message(
        &self,
        message: &Message,
        operation: &str,
        conversation_id: &str,
    ) -> bool {
        self.can_modify_author(
            conversation_id,
            &message.author_id,
            message.author(),
            operation,
        )
    }

    pub(crate) fn can_modify_author(
        &self,
        conversation_id: &str,
        author_id: &str,
        author: &str,
        operation: &str,
    ) -> bool {
        let Some(snapshot) = self.snapshot() else {
            return false;
        };
        if !self.has_operation("commands") || snapshot.conversation(conversation_id).is_none() {
            return false;
        }
        let (command, own_grant, any_grant) = match operation {
            "edit" => ("/edit", "w:message.edit.own", "w:message.edit.any"),
            "delete" => ("/retract", "w:message.retract.own", "w:message.retract.any"),
            _ => return false,
        };
        let (permissions, commands) = if let Some(room) = snapshot.room(conversation_id) {
            (&room.permissions, &room.commands)
        } else if let Some(access) = snapshot
            .private_access
            .values()
            .find(|access| access.id == conversation_id)
        {
            (&access.permissions, &access.commands)
        } else {
            return false;
        };
        let own = if author_id.is_empty() {
            author == snapshot.username()
        } else {
            author_id == snapshot.account.id
        };
        (self.inner.api.is_user() || commands.iter().any(|entry| entry.name == command))
            && permissions
                .iter()
                .any(|grant| grant == any_grant || (own && grant == own_grant))
    }

    pub fn room_settings_dir(&self, conversation_id: &str) -> Option<u64> {
        let tree = self.tree_snapshot();
        let room = tree.room_root(conversation_id)?;
        tree.child(room, "settings").map(|node| node.ino)
    }

    pub fn setting_dir(&self, scope: &Scope, kind: SettingKind) -> Option<u64> {
        let tree = self.tree_snapshot();
        let parent = match scope {
            Scope::Global => paths::SETTINGS,
            Scope::Room(conversation) => {
                let room = tree.room_root(conversation)?;
                tree.child(room, "settings")?.ino
            }
        };
        let name = match kind {
            SettingKind::Color => "color",
            SettingKind::DisplayName => "display-name",
        };
        tree.child(parent, name).map(|node| node.ino)
    }

    pub fn attachment_listing(&self, conversation_id: &str) -> BTreeMap<String, u64> {
        let tree = self.tree_snapshot();
        let mut result = BTreeMap::new();
        if let Some(room) = tree.room_root(conversation_id)
            && let Some(attachments) = tree.child(room, "attachments")
        {
            for node in tree.children_of(attachments.ino) {
                result.insert(node.name.clone(), node.ino);
            }
        }
        result
    }

    pub fn message_attachment_nodes(
        &self,
        conversation_id: &str,
        message_id: &str,
    ) -> BTreeMap<String, u64> {
        let tree = self.tree_snapshot();
        let mut result = BTreeMap::new();
        if let Some(parent) = self.message_attachments_dir(conversation_id, message_id) {
            for node in tree.children_of(parent) {
                result.insert(node.name.clone(), node.ino);
            }
        }
        result
    }

    pub async fn snapshot_or_refresh(&self) -> Result<Snapshot> {
        match self.snapshot() {
            Some(snapshot) => Ok(snapshot.as_ref().clone()),
            None => Ok(self.refresh_snapshot().await?.as_ref().clone()),
        }
    }
}

fn names(tree: &Tree, parent: u64) -> Vec<String> {
    tree.children_of(parent)
        .into_iter()
        .map(|node| node.name.clone())
        .collect()
}

fn prune_named(tree: &mut Tree, parent: u64, name: &str, keep: bool) {
    if keep {
        return;
    }
    let stale: Vec<u64> = tree
        .children_of(parent)
        .into_iter()
        .filter(|node| node.name == name)
        .map(|node| node.ino)
        .collect();
    for ino in stale {
        tree.remove_subtree(ino);
    }
}
