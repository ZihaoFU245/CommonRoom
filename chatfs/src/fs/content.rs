use std::fmt::Write as _;

use serde_json::json;

use crate::api::types::{Message, render_message_body};
use crate::error::{Error, Result};
use crate::fs::tree::{
    AccountFile, LaunchKind, MessageFile, Node, NodeKind, RoomFile, Scope, SettingFile, SettingKind,
};
use crate::fs::{ChatFs, paths};
use crate::naming;

const DYNAMIC_TEXT_FALLBACK: u64 = 8 * 1024 * 1024;

pub const COLOR_PALETTE: &[&str] = &[
    "red", "orange", "amber", "yellow", "lime", "green", "emerald", "teal", "cyan", "sky", "blue",
    "indigo", "violet", "purple", "fuchsia", "pink",
];

impl ChatFs {
    pub fn mode_for(&self, node: &Node) -> u16 {
        match &node.kind {
            NodeKind::Root
            | NodeKind::Accounts
            | NodeKind::Account(_)
            | NodeKind::Direct
            | NodeKind::Settings
            | NodeKind::RoomSettings(_)
            | NodeKind::SettingGroup { .. }
            | NodeKind::Server
            | NodeKind::Commands(_)
            | NodeKind::Room(_)
            | NodeKind::Attachments(_)
            | NodeKind::Messages(_)
            | NodeKind::Author { .. }
            | NodeKind::Message { .. }
            | NodeKind::MessageAttachments { .. } => 0o555,
            NodeKind::EventsLink
            | NodeKind::AuthorLink { .. }
            | NodeKind::MessageAttachmentLink { .. } => 0o777,
            NodeKind::Readme
            | NodeKind::Status
            | NodeKind::OnlineAccounts
            | NodeKind::MediaQuota => 0o444,
            NodeKind::Launcher { .. } => 0o555,
            NodeKind::Setting {
                scope,
                kind,
                file: SettingFile::Value,
            } => {
                // Keep the documented writable mode in read-only mounts so
                // opens fail with EROFS from the filesystem rather than EACCES
                // from the kernel's mode check.
                if self.config().read_only || self.setting_writable(scope, *kind) {
                    0o644
                } else {
                    0o444
                }
            }
            NodeKind::MessageFile {
                conversation,
                author_id,
                author,
                file: MessageFile::Body,
                ..
            } if self.can_modify_author(conversation, author_id, author, "edit") => 0o644,
            NodeKind::AccountFile { .. }
            | NodeKind::RoomFile { .. }
            | NodeKind::MessageFile { .. }
            | NodeKind::MessageAttachment { .. }
            | NodeKind::Attachment { .. }
            | NodeKind::Setting { .. } => 0o444,
        }
    }

    pub fn setattr_allowed(&self, node: &Node) -> bool {
        match &node.kind {
            NodeKind::Setting {
                scope,
                kind,
                file: SettingFile::Value,
            } => self.setting_writable(scope, *kind),
            _ => false,
        }
    }

    pub fn setting_writable(&self, scope: &Scope, kind: SettingKind) -> bool {
        if self.config().read_only {
            return false;
        }
        // A credential without the profile scope can read settings but cannot
        // replace them. Fixtures without a credential projection are permissive.
        let operations = self.operations();
        if !operations.is_empty() && !operations.get("profile").copied().unwrap_or(false) {
            return false;
        }
        match scope {
            Scope::Global => true,
            Scope::Room(conversation) => {
                let Some(room) = self.room_view(conversation) else {
                    return false;
                };
                if !room.is_member {
                    return false;
                }
                let permissions: &[&str] = match kind {
                    SettingKind::Color => &["w:account.color.own", "w:account.color.any"],
                    SettingKind::DisplayName => {
                        &["w:account.displayname.own", "w:account.displayname.any"]
                    }
                };
                room.permissions
                    .iter()
                    .any(|permission| permissions.contains(&permission.as_str()))
            }
        }
    }

    pub fn setting_value(&self, scope: &Scope, kind: SettingKind) -> String {
        let Some(snapshot) = self.snapshot() else {
            return String::new();
        };
        let username = snapshot.username().to_owned();
        match kind {
            SettingKind::Color => {
                let value = match scope {
                    Scope::Global => snapshot.colors.get(&username).cloned(),
                    Scope::Room(conversation) => self.room_view(conversation).and_then(|room| {
                        room.colors
                            .get(&username)
                            .or_else(|| room.colors.get(&snapshot.account.id))
                            .cloned()
                    }),
                };
                match value {
                    Some(value) if !value.trim().is_empty() => format!("{value}\n"),
                    _ if matches!(scope, Scope::Room(_)) => "inherit\n".to_owned(),
                    _ => "default\n".to_owned(),
                }
            }
            SettingKind::DisplayName => {
                let value = match scope {
                    Scope::Global => snapshot.display_names.get(&username).cloned(),
                    Scope::Room(conversation) => self.room_view(conversation).and_then(|room| {
                        room.display_names
                            .get(&username)
                            .or_else(|| room.display_names.get(&snapshot.account.id))
                            .cloned()
                    }),
                };
                match value.filter(|value| !value.trim().is_empty()) {
                    Some(value) => format!("{value}\n"),
                    None if matches!(scope, Scope::Room(_)) => "inherit\n".to_owned(),
                    None => String::new(),
                }
            }
        }
    }

    pub fn mentions_account(&self, message: &Message) -> bool {
        self.snapshot().is_some_and(|snapshot| {
            message.mention_all
                || message
                    .mentions
                    .iter()
                    .any(|name| name == snapshot.username())
        })
    }

    pub fn setting_options(&self, kind: SettingKind) -> String {
        match kind {
            SettingKind::Color => {
                let mut out = String::from(
                    "# Allowed colors: one palette name; `default` clears a global value and `inherit` clears a room override.\n",
                );
                for color in COLOR_PALETTE {
                    let _ = writeln!(out, "# {color}");
                }
                out
            }
            SettingKind::DisplayName => {
                "# Display name override for this account.\n# UTF-8, at most 256 bytes. Empty clears the global value; `inherit` clears a room override.\n".to_owned()
            }
        }
    }

    pub fn content_size(&self, node: &Node) -> u64 {
        match &node.kind {
            NodeKind::Readme => paths::readme_body(self.mountpoint()).len() as u64,
            NodeKind::Launcher {
                kind,
                conversation,
                message_id,
            } => self
                .launcher_script(kind, conversation.as_deref(), message_id.as_deref())
                .len() as u64,
            NodeKind::Setting { scope, kind, file } => match file {
                SettingFile::Options => self.setting_options(*kind).len() as u64,
                SettingFile::Value => self.setting_value(scope, *kind).len() as u64,
            },
            NodeKind::Status => self.status_content().len() as u64,
            NodeKind::MediaQuota => self.dynamic_size(node),
            NodeKind::OnlineAccounts => self.online_content().len() as u64,
            NodeKind::EventsLink => self.event_socket().as_os_str().len() as u64,
            NodeKind::AuthorLink { target, .. }
            | NodeKind::MessageAttachmentLink { target, .. } => target.len() as u64,
            NodeKind::MessageFile {
                conversation,
                message_id,
                file,
                ..
            } => self
                .message_file_size(conversation, message_id, *file)
                .unwrap_or_else(|| self.dynamic_size(node)),
            NodeKind::Attachment { media_id, .. } => {
                self.media_cache_get(media_id).map_or(0, |info| info.size)
            }
            NodeKind::MessageAttachment { media_id, .. } => {
                self.media_cache_get(media_id).map_or(0, |info| info.size)
            }
            NodeKind::AccountFile { account, file } => {
                self.account_content(account, *file).len() as u64
            }
            NodeKind::RoomFile { conversation, file } => match file {
                RoomFile::Info => self.room_info(conversation).len() as u64,
                RoomFile::Members => self.room_members(conversation).len() as u64,
                RoomFile::Recent | RoomFile::Mentions => self
                    .cached_room_size(conversation, *file)
                    .unwrap_or_else(|| self.dynamic_size(node)),
            },
            _ => 0,
        }
    }

    // FSKit treats a short read before the advertised EOF as an I/O error.
    // Linux direct I/O can defer fetching the content until open.
    fn dynamic_size(&self, node: &Node) -> u64 {
        if cfg!(target_os = "macos") {
            self.block_on(self.content(node))
                .map_or(0, |bytes| bytes.len() as u64)
        } else {
            DYNAMIC_TEXT_FALLBACK
        }
    }

    fn cached_room_size(&self, conversation_id: &str, file: RoomFile) -> Option<u64> {
        let slot = self.room_state(conversation_id);
        let guard = slot.try_lock().ok()?;
        let tail = guard.tail.as_ref()?;
        if cfg!(target_os = "macos") && tail.fetched_at.elapsed() >= self.config().metadata_ttl {
            return None;
        }
        let messages = &tail.messages;
        let text = match file {
            RoomFile::Recent => {
                let start = messages.len().saturating_sub(100);
                self.transcript(conversation_id, &messages[start..])
            }
            RoomFile::Mentions => {
                let refs: Vec<&Message> = messages
                    .iter()
                    .filter(|message| self.mentions_account(message))
                    .collect();
                self.transcript_refs(conversation_id, &refs)
            }
            RoomFile::Info | RoomFile::Members => return None,
        };
        Some(text.len() as u64)
    }

    fn message_file_size(
        &self,
        conversation_id: &str,
        message_id: &str,
        file: MessageFile,
    ) -> Option<u64> {
        let slot = self.room_state(conversation_id);
        let guard = slot.try_lock().ok()?;
        let message = guard
            .tail
            .as_ref()?
            .messages
            .iter()
            .find(|message| message.id == message_id)?;
        Some(match file {
            MessageFile::Body => message.text.len() as u64,
            MessageFile::Info => self.message_info(message).len() as u64,
            MessageFile::Reactions => self.reactions_content(message).len() as u64,
        })
    }

    pub async fn content(&self, node: &Node) -> Result<Vec<u8>> {
        let bytes = match &node.kind {
            NodeKind::Readme => paths::readme_body(self.mountpoint()).into_bytes(),
            NodeKind::Launcher {
                kind,
                conversation,
                message_id,
            } => self
                .launcher_script(kind, conversation.as_deref(), message_id.as_deref())
                .into_bytes(),
            NodeKind::Status => self.status_content().into_bytes(),
            NodeKind::MediaQuota => self.media_quota_content().await?,
            NodeKind::OnlineAccounts => self.online_content().into_bytes(),
            NodeKind::AccountFile { account, file } => self.account_content(account, *file),
            NodeKind::RoomFile { conversation, file } => {
                self.room_content(conversation, *file).await?
            }
            NodeKind::MessageFile {
                conversation,
                message_id,
                file,
                ..
            } => {
                self.message_content(conversation, message_id, *file)
                    .await?
            }
            NodeKind::Setting { scope, kind, file } => match file {
                SettingFile::Options => self.setting_options(*kind).into_bytes(),
                SettingFile::Value => self.setting_value(scope, *kind).into_bytes(),
            },
            NodeKind::Attachment { .. } | NodeKind::MessageAttachment { .. } => {
                return Err(Error::unsupported(
                    "attachment data is streamed, not buffered",
                ));
            }
            _ => return Err(Error::unsupported("node has no static file content")),
        };
        Ok(bytes)
    }

    pub fn launcher_script(
        &self,
        _kind: &LaunchKind,
        _conversation: Option<&str>,
        _message_id: Option<&str>,
    ) -> String {
        // Every executable resolves its own mounted path at run time. The
        // client validates that path under the mount and forwards to the
        // daemon, so borrowing a script out of the mount does not grant an
        // action.
        let executable = shell_quote(&self.executable().to_string_lossy());
        format!("#!/bin/sh\nexec {executable} invoke \"$0\" -- \"$@\"\n")
    }

    pub fn status_content(&self) -> String {
        let snapshot = self.snapshot();
        let pending: Vec<_> = self
            .pending()
            .into_iter()
            .map(|(key, pending)| {
                json!({
                    "key": key,
                    "description": pending.description,
                    "since": pending.since,
                    "deadline": pending.deadline,
                    "replayable": pending.replayable_at(self.now()),
                })
            })
            .collect();
        json!({
            "mountpoint": self.mountpoint().display().to_string(),
            "server": self.config().server.as_str(),
            "instance": self.config().instance,
            "account": snapshot.as_ref().map_or_else(String::new, |snapshot| snapshot.account.id.clone()),
            "username": snapshot.as_ref().map_or_else(String::new, |snapshot| snapshot.username().to_owned()),
            "connected": self.connected(),
            "rooms": snapshot.as_ref().map_or(0, |snapshot| snapshot.conversations.len()),
            "checkpoint": snapshot.as_ref().and_then(|snapshot| snapshot.resume.clone()),
            "pending": pending,
            "resync_generation": self.inner.resync_generation.load(std::sync::atomic::Ordering::Relaxed),
        })
        .to_string()
        + "\n"
    }

    pub async fn media_quota_content(&self) -> Result<Vec<u8>> {
        if !self.inner.api.is_user() && !self.has_operation("library") {
            return Err(Error::permission(
                "media quota requires the `library` worker operation; mount with ,library when using an issuer or supply a worker with library access",
            ));
        }
        // Share the snapshot between FSKit's attribute queries and open.
        #[cfg(target_os = "macos")]
        let mut cached = self.inner.quota_snapshot.lock().await;
        #[cfg(target_os = "macos")]
        if let Some((at, bytes)) = cached.as_ref()
            && at.elapsed() < super::TTL
        {
            return Ok(bytes.clone());
        }
        let config = self.inner.api.media_config().await?;
        let quota = self.inner.api.media_quota().await?;
        let mut out = json!({
            "enabled": config.enabled,
            "max_size": config.max_size,
            "usage": quota.usage,
            "quota": quota.quota,
            "cleanup_bytes": quota.cleanup_bytes,
            "cleanup_objects": quota.cleanup_objects,
            "oldest_cleanup": quota.oldest_cleanup,
            "uploads_paused": quota.uploads_paused,
        })
        .to_string();
        out.push('\n');
        let bytes = out.into_bytes();
        #[cfg(target_os = "macos")]
        {
            *cached = Some((std::time::Instant::now(), bytes.clone()));
        }
        Ok(bytes)
    }

    pub fn online_content(&self) -> String {
        let mut online: Vec<String> = self.online().into_iter().collect();
        online.sort();
        let mut out = String::new();
        for account in online {
            let _ = writeln!(out, "{account}");
        }
        out
    }

    fn account_content(&self, account: &str, file: AccountFile) -> Vec<u8> {
        let snapshot = self.snapshot();
        match file {
            AccountFile::Profile => {
                let display = snapshot
                    .as_ref()
                    .and_then(|snapshot| snapshot.display_names.get(account).cloned())
                    .unwrap_or_else(|| account.to_owned());
                format!("username: {account}\ndisplay_name: {display}\n").into_bytes()
            }
            AccountFile::Presence => {
                let online = self.online().contains(account);
                format!(
                    "username: {account}\nstate: {}\n",
                    if online { "online" } else { "offline" }
                )
                .into_bytes()
            }
        }
    }

    pub async fn room_content(&self, conversation_id: &str, file: RoomFile) -> Result<Vec<u8>> {
        match file {
            RoomFile::Recent => {
                let tail = self.ensure_tail(conversation_id).await?;
                let start = tail.messages.len().saturating_sub(100);
                Ok(self
                    .transcript(conversation_id, &tail.messages[start..])
                    .into_bytes())
            }
            RoomFile::Mentions => {
                let tail = self.ensure_tail(conversation_id).await?;
                let messages: Vec<&Message> = tail
                    .messages
                    .iter()
                    .filter(|message| self.mentions_account(message))
                    .collect();
                Ok(self
                    .transcript_refs(conversation_id, &messages)
                    .into_bytes())
            }
            RoomFile::Info => Ok(self.room_info(conversation_id).into_bytes()),
            RoomFile::Members => Ok(self.room_members(conversation_id).into_bytes()),
        }
    }

    pub async fn message_content(
        &self,
        conversation_id: &str,
        message_id: &str,
        file: MessageFile,
    ) -> Result<Vec<u8>> {
        let message = self.message_by_id(conversation_id, message_id).await?;
        match file {
            MessageFile::Body => Ok(message.text.into_bytes()),
            MessageFile::Info => Ok(self.message_info(&message).into_bytes()),
            MessageFile::Reactions => Ok(self.reactions_content(&message).into_bytes()),
        }
    }

    pub fn transcript(&self, conversation_id: &str, messages: &[Message]) -> String {
        let refs: Vec<&Message> = messages.iter().collect();
        self.transcript_refs(conversation_id, &refs)
    }

    pub fn transcript_refs(&self, conversation_id: &str, messages: &[&Message]) -> String {
        let mut messages = messages.to_vec();
        messages.sort_by(|left, right| {
            left.time
                .cmp(&right.time)
                .then_with(|| left.sequence.cmp(&right.sequence))
                .then_with(|| left.id.cmp(&right.id))
        });
        let mut out = String::new();
        for message in messages {
            let reference = self.message_reference(conversation_id, message);
            let body = render_message_body(message);
            let body = body.trim_end_matches('\n').replace('\n', "\n  ");
            let _ = writeln!(
                out,
                "{}  {}  {}",
                naming::clock_timestamp(message.time),
                reference,
                body
            );
        }
        out
    }

    fn message_reference(&self, conversation_id: &str, message: &Message) -> String {
        let author_id = if message.author_id.is_empty() {
            message.author()
        } else {
            message.author_id.as_str()
        };
        let tree = self.tree_snapshot();
        if let Some(room) = tree.room_root(conversation_id)
            && let Some(messages) = tree.child(room, "messages")
        {
            for author in tree.children_of(messages.ino) {
                if matches!(&author.kind, NodeKind::Author { author_id: value, .. } if value == author_id)
                {
                    return format!("{}/{}", author.name, message.id);
                }
            }
        }
        format!(
            "{}/{}",
            naming::encode_component(message.author()),
            message.id
        )
    }

    fn room_info(&self, conversation_id: &str) -> String {
        let conversation = self.conversation(conversation_id);
        let room = self.room_view(conversation_id);
        let mut out = String::new();
        let _ = writeln!(out, "conversation_id: {conversation_id}");
        let _ = writeln!(
            out,
            "kind: {}",
            if conversation.as_ref().is_some_and(|value| value.is_direct()) {
                "direct"
            } else {
                "room"
            }
        );
        if let Some(room) = &room {
            let _ = writeln!(out, "name: {}", room.name);
            let _ = writeln!(out, "id: {}", room.id);
            let _ = writeln!(out, "owner: {}", room.owner);
            let _ = writeln!(out, "is_member: {}", room.is_member);
            let _ = writeln!(out, "members: {}", room.members.len());
            let _ = writeln!(out, "permissions: {}", room.permissions.join(","));
            let _ = writeln!(out, "can_mention_all: {}", room.can_mention_all);
        }
        if let Some(conversation) = conversation {
            let _ = writeln!(out, "send: {}", conversation.permissions.send);
            let _ = writeln!(out, "reply: {}", conversation.permissions.reply);
            let _ = writeln!(out, "react: {}", conversation.permissions.react);
            let _ = writeln!(out, "content_revision: {}", conversation.content_revision);
            if let Some(count) = self.unread_count(&conversation) {
                let _ = writeln!(out, "unread_count: {count}");
            }
        }
        let _ = writeln!(out, "synced: {}", self.connected());
        out
    }

    fn room_members(&self, conversation_id: &str) -> String {
        let Some(snapshot) = self.snapshot() else {
            return String::new();
        };
        let mut members = if let Some(room) = self.room_view(conversation_id) {
            room.members
        } else if let Some(conversation) = self.conversation(conversation_id)
            && conversation.is_direct()
        {
            // A direct chat is visible only to its two participants even when
            // the server also exposes the broader user directory for presence.
            let mut members = conversation.members.clone();
            if members.is_empty() {
                members.push(snapshot.username().to_owned());
                let peer = snapshot.conversation_name(conversation_id);
                if !peer.is_empty() {
                    members.push(peer);
                }
            }
            members
        } else {
            snapshot.users.clone()
        };
        if members.is_empty() {
            members = snapshot.users.clone();
        }
        members.sort();
        members.dedup();
        let mut out = String::new();
        for member in members {
            if !member.trim().is_empty() {
                let _ = writeln!(out, "{member}");
            }
        }
        out
    }

    fn message_info(&self, message: &Message) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "id: {}", message.id);
        let _ = writeln!(out, "from: {}", message.author());
        let _ = writeln!(out, "author_id: {}", message.author_id);
        let _ = writeln!(out, "sent_at: {}", naming::local_timestamp(message.time));
        let _ = writeln!(out, "sequence: {}", message.sequence);
        let _ = writeln!(out, "edited: {}", message.edited);
        let _ = writeln!(out, "text: {}", message.text);
        let _ = writeln!(out, "markdown: {}", message.markdown);
        let _ = writeln!(out, "mentions_you: {}", self.mentions_account(message));
        if let Some(reply) = &message.reply {
            let _ = writeln!(out, "reply_to: {}", reply.id);
            let _ = writeln!(out, "reply_from: {}", reply.from);
        }
        if !message.mentions.is_empty() {
            let _ = writeln!(out, "mentions: {}", message.mentions.join(","));
        }
        if !message.reactions.is_empty() {
            let _ = writeln!(
                out,
                "reactions: {}",
                serde_json::to_string(&message.reactions).unwrap_or_else(|_| "{}".to_owned())
            );
        }
        let attachments = naming::media_references(&message.text)
            .into_iter()
            .map(|reference| reference.id)
            .collect::<Vec<_>>();
        if !attachments.is_empty() {
            let _ = writeln!(out, "attachments: {}", attachments.join(","));
        }
        out
    }

    fn reactions_content(&self, message: &Message) -> String {
        let mut out = String::new();
        for (emoji, names) in &message.reactions {
            let _ = writeln!(out, "{emoji}\t{}\t{}", names.len(), names.join(","));
        }
        out
    }
}

pub fn shell_quote(value: &str) -> String {
    if value.is_empty() {
        return "''".to_owned();
    }
    let mut out = String::from("'");
    for character in value.chars() {
        if character == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(character);
        }
    }
    out.push('\'');
    out
}
