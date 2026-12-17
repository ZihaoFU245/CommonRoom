use std::collections::BTreeMap;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Snapshot {
    #[serde(default)]
    pub account: Account,
    #[serde(default)]
    pub account_access: Option<ConversationAccess>,
    #[serde(default)]
    pub commands: Vec<Command>,
    #[serde(default)]
    pub credential: serde_json::Value,
    #[serde(default)]
    pub conversations: Vec<Conversation>,
    #[serde(default)]
    pub server_instance: serde_json::Value,
    #[serde(default)]
    pub sync: Option<SnapshotVersion>,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub display_names: BTreeMap<String, String>,
    #[serde(default)]
    pub colors: BTreeMap<String, String>,
    #[serde(default)]
    pub online: Vec<String>,
    #[serde(default)]
    pub private_peers: Vec<String>,
    #[serde(default)]
    pub private_access: BTreeMap<String, ConversationAccess>,
    #[serde(default)]
    pub users: Vec<String>,
    #[serde(default)]
    pub preferences: BTreeMap<String, String>,
    #[serde(default)]
    pub rooms: Vec<RoomView>,
    #[serde(default)]
    pub direct: Vec<Message>,
    #[serde(default)]
    pub resume: Option<String>,
    #[serde(default)]
    pub unread: BTreeMap<String, Unread>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SnapshotVersion {
    pub instance: String,
    pub revision: u64,
}

impl Snapshot {
    pub fn id(&self) -> String {
        format!("{}/{}", self.server_instance_id(), self.account.id)
    }

    pub fn server_instance_id(&self) -> String {
        let value = &self.server_instance;
        if let Some(instance) = value.get("instance_id").and_then(|v| v.as_str()) {
            return instance.to_owned();
        }
        if let Some(instance) = value.get("instance").and_then(|v| v.as_str()) {
            return instance.to_owned();
        }
        value
            .as_str()
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| "server".to_owned())
    }

    pub fn username(&self) -> &str {
        if !self.username.is_empty() {
            return &self.username;
        }
        if self.account.username.is_empty() {
            &self.account.id
        } else {
            &self.account.username
        }
    }

    pub fn room(&self, id: &str) -> Option<&RoomView> {
        self.rooms.iter().find(|room| room.id == id)
    }

    pub fn room_name(&self, id: &str) -> String {
        if let Some(room) = self.room(id)
            && !room.name.trim().is_empty()
        {
            return room.name.clone();
        }
        id.to_owned()
    }

    pub fn conversation_name(&self, id: &str) -> String {
        if let Some(conversation) = self.conversation(id) {
            match conversation.kind(self) {
                ConversationKind::Direct(peer) => {
                    // Peer usernames, not display names, are the stable direct
                    // chat identity. Display names remain under accounts/.
                    let key = if peer.is_empty() { id } else { &peer };
                    return key.to_owned();
                }
                ConversationKind::Room(room) => return self.room_name(&room),
            }
        }
        self.room_name(id)
    }

    pub fn conversation(&self, id: &str) -> Option<&Conversation> {
        self.conversations.iter().find(|item| item.id == id)
    }

    pub fn credential_operations(&self) -> BTreeMap<String, bool> {
        crate::api::client::credential_operations(&self.credential).unwrap_or_default()
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Account {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub username: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConversationAccess {
    pub id: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub commands: Vec<Command>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RoomView {
    #[serde(default)]
    pub display_names: BTreeMap<String, String>,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub commands: Vec<Command>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub is_member: bool,
    #[serde(default)]
    pub can_mention_all: bool,
    #[serde(default)]
    pub can_add_members: bool,
    #[serde(default)]
    pub can_kick_members: bool,
    #[serde(default)]
    pub can_rename_room: bool,
    #[serde(default)]
    pub can_leave_room: bool,
    #[serde(default)]
    pub can_delete_room: bool,
    #[serde(default)]
    pub can_clean_history: bool,
    #[serde(default)]
    pub colors: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MessageColors {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub values: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AttachmentShare {
    #[serde(default)]
    pub media_id: String,
    #[serde(default)]
    pub filename: String,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub message_sequence: u64,
    #[serde(default)]
    pub sent_at: u64,
    #[serde(default)]
    pub expires_at: Option<u64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct AttachmentPage {
    #[serde(default)]
    pub items: Vec<AttachmentShare>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Conversation {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub view: String,
    #[serde(default)]
    pub permissions: Permissions,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default)]
    pub unread: Option<Unread>,
    #[serde(default)]
    pub content_revision: u64,
    #[serde(skip)]
    pub(crate) shared_private: bool,
}

impl Conversation {
    /// Direct-peer identity. The bot API uses a stable conversation UUID as
    /// `id` and carries the peer in `view` (`@direct:<peer>`); fixtures and
    /// older projections sometimes put the peer in `id`, so both are accepted.
    pub fn direct_peer(&self, snapshot: &Snapshot) -> Option<String> {
        if self.shared_private {
            return None;
        }
        let from_view = self.view.strip_prefix("@direct:").map(str::to_owned);
        if let Some(peer) = from_view.filter(|peer| !peer.is_empty()) {
            return Some(peer);
        }
        if let Some(peer) = self
            .id
            .strip_prefix("@direct:")
            .filter(|peer| !peer.is_empty())
        {
            return Some(peer.to_owned());
        }
        let private = self
            .view
            .strip_prefix("@private:")
            .or_else(|| self.id.strip_prefix("@private:"))?;
        let parts: Vec<&str> = private.split(':').collect();
        let [first, second] = parts.as_slice() else {
            return None;
        };
        let own = [snapshot.username(), snapshot.account.id.as_str()];
        if own.contains(first) && !second.is_empty() {
            return Some((*second).to_owned());
        }
        if own.contains(second) && !first.is_empty() {
            return Some((*first).to_owned());
        }
        None
    }

    pub fn kind(&self, snapshot: &Snapshot) -> ConversationKind {
        self.direct_peer(snapshot).map_or_else(
            || ConversationKind::Room(self.id.clone()),
            ConversationKind::Direct,
        )
    }

    pub fn is_direct(&self) -> bool {
        !self.shared_private
            && (self.view.starts_with("@direct:")
                || self.id.starts_with("@direct:")
                || self.view.starts_with("@private:")
                || self.id.starts_with("@private:"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConversationKind {
    Room(String),
    Direct(String),
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Permissions {
    #[serde(default)]
    pub send: bool,
    #[serde(default)]
    pub reply: bool,
    #[serde(default)]
    pub react: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Unread {
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub first: Option<u64>,
    #[serde(default)]
    pub through: Option<u64>,
    #[serde(default)]
    pub oldest: Option<u64>,
    #[serde(default)]
    pub revision: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Message {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub author_id: String,
    #[serde(default)]
    pub private_id: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub markdown: bool,
    #[serde(default)]
    pub edited: bool,
    #[serde(default)]
    pub time: u64,
    #[serde(default)]
    pub sequence: u64,
    #[serde(default)]
    pub reactions: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub reply: Option<Reply>,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub mention_all: bool,
    #[serde(default)]
    pub from_bot: bool,
}

impl Message {
    pub fn reply_to(&self) -> Option<&str> {
        self.reply.as_ref().map(|reply| reply.id.as_str())
    }

    pub fn author(&self) -> &str {
        if self.from.is_empty() {
            &self.author_id
        } else {
            &self.from
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Reply {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub author_id: Option<String>,
    #[serde(default)]
    pub from: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub sequence: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct History {
    #[serde(default)]
    pub conversation_id: String,
    #[serde(default)]
    pub content_revision: u64,
    #[serde(default)]
    pub view: String,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub has_before: bool,
    #[serde(default)]
    pub has_after: bool,
    #[serde(default)]
    pub has_below: bool,
    #[serde(default)]
    pub message_display_names: Option<MessageDisplayNames>,
    #[serde(default)]
    pub name_colors: Option<MessageColors>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MessageDisplayNames {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub values: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Command {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub usage: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub requirements: String,
    #[serde(default)]
    pub section: String,
    #[serde(default)]
    pub admin: bool,
    #[serde(default)]
    pub subcommands: Vec<Subcommand>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Subcommand {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub usage: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub subcommands: Vec<Subcommand>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SendResult {
    pub message: Message,
    #[serde(default)]
    pub replayed: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CommandResult {
    #[serde(default)]
    pub result: String,
    #[serde(default)]
    pub replayed: bool,
    #[serde(default)]
    pub expires: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MediaConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub max_size: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MediaQuota {
    #[serde(default)]
    pub usage: u64,
    #[serde(default)]
    pub quota: u64,
    #[serde(default)]
    pub cleanup_bytes: u64,
    #[serde(default)]
    pub cleanup_objects: u64,
    #[serde(default)]
    pub oldest_cleanup: Option<u64>,
    #[serde(default)]
    pub uploads_paused: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct MediaInfo {
    #[serde(default)]
    pub media_id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub filename: String,
    #[serde(default)]
    pub expires: Option<u64>,
    #[serde(default)]
    pub expired: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UploadAllocation {
    #[serde(default)]
    pub media_id: String,
    #[serde(default)]
    pub upload: UploadTicket,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UploadTicket {
    #[serde(default = "default_put")]
    pub method: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CompletedUpload {
    #[serde(default)]
    pub media_id: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub filename: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ApiErrorEnvelope {
    #[serde(default)]
    pub error: ApiErrorBody,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ApiErrorBody {
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub retryable: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct BotCommand {
    pub name: String,
    pub usage: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subcommands: Vec<BotCommand>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub operator_only: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CredentialSlots {
    #[serde(default)]
    pub used: usize,
    #[serde(default)]
    pub limit: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CredentialCapabilities {
    #[serde(default)]
    pub operations: Vec<String>,
    #[serde(default)]
    pub credentials: CredentialSlots,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Frame {
    Snapshot(Box<Snapshot>),
    Error {
        #[serde(default)]
        error: ApiErrorBody,
        #[serde(default)]
        id: serde_json::Value,
        #[serde(default)]
        text: String,
    },
    Notice {
        id: u64,
        text: String,
    },
    Conversation(Box<ConversationFrame>),
    ConversationDelta(Box<ConversationDeltaFrame>),
    Read {
        unread: BTreeMap<String, Unread>,
    },
    Presence(PresenceFrame),
    Resumed(ResumedFrame),
    Interrupt(InterruptFrame),
    CommandsRequest(CommandsRequestFrame),
    ConfigAck {
        #[serde(default)]
        id: Option<String>,
    },
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct CommandsRequestFrame {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub conversation_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ResumedFrame {
    #[serde(default)]
    pub instance: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConversationDeltaFrame {
    #[serde(default)]
    pub view: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub base_revision: u64,
    #[serde(default)]
    pub removed: Vec<u64>,
    #[serde(default)]
    pub upsert: Vec<Message>,
    #[serde(default)]
    pub unread: Option<Unread>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ConversationFrame {
    #[serde(default)]
    pub view: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub unread: Option<Unread>,
    #[serde(default)]
    pub message_display_names: Option<MessageDisplayNames>,
    #[serde(default)]
    pub name_colors: Option<MessageColors>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct InterruptFrame {
    #[serde(default)]
    pub conversation_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub requester: Requester,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Requester {
    #[serde(default)]
    pub account_id: String,
    #[serde(default)]
    pub username: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct PresenceFrame {
    #[serde(default)]
    pub online: Vec<String>,
}

pub fn default_true() -> bool {
    true
}

fn default_put() -> String {
    "PUT".to_owned()
}

pub fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

pub fn time_to_system_time(seconds: u64) -> std::time::SystemTime {
    std::time::UNIX_EPOCH
        .checked_add(std::time::Duration::from_secs(seconds))
        .unwrap_or(std::time::UNIX_EPOCH)
}

pub fn system_time_to_unix(time: std::time::SystemTime) -> u64 {
    time.duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

/// Rewrite `@[Name](id)` and `@[Name](#id)` mentions to `@Name`.
pub fn rewrite_mentions(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'@'
            && bytes.get(index + 1) == Some(&b'[')
            && let Some(close_bracket) = text[index + 2..].find(']')
        {
            let bracket_end = index + 2 + close_bracket;
            if bytes.get(bracket_end + 1) != Some(&b'(') {
                output.push('@');
                index += 1;
                continue;
            }
            let target_start = bracket_end + 2;
            if let Some(close_paren) = text[target_start..].find(')') {
                let name = &text[index + 2..bracket_end];
                output.push('@');
                output.push_str(name);
                index = target_start + close_paren + 1;
                continue;
            }
        }
        let character = text[index..].chars().next().unwrap_or(' ');
        output.push(character);
        index += character.len_utf8();
    }
    output
}

/// Render message content deterministically. Bot API text is literal Markdown,
/// so the body is the text unchanged except for mention rewriting.
pub fn render_message_body(message: &Message) -> String {
    let mut body = rewrite_mentions(&message.text);
    body = body.replace('\r', "");
    if !body.ends_with('\n') {
        body.push('\n');
    }
    body
}

/// A short, stable, OS-safe form of an arbitrary name.
pub fn sanitize_component(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    for character in value.chars() {
        if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
            output.push(character);
        } else {
            output.push('_');
        }
    }
    if output.is_empty() || output.starts_with('.') {
        let mut prefixed = String::from("_");
        prefixed.push_str(&output);
        output = prefixed;
    }
    if output.len() > 96 {
        output.truncate(96);
        output.push_str(&format!("_{:016x}", fnv1a(value.as_bytes())));
    }
    output
}

pub fn sanitize_attachment_name(value: &str) -> String {
    let value = value.rsplit('/').next().unwrap_or(value);
    let name = sanitize_component(value);
    if name == "_" {
        "attachment".to_owned()
    } else {
        name
    }
}

pub fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    hash
}

/// Display bytes for a message when markdown extraction is requested.
pub fn markdown_summary(message: &Message) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "id: {}", message.id);
    let _ = writeln!(out, "sequence: {}", message.sequence);
    let _ = writeln!(out, "from: {}", message.author());
    let _ = writeln!(out, "author_id: {}", message.author_id);
    let _ = writeln!(out, "time: {}", message.time);
    let _ = writeln!(out, "edited: {}", message.edited);
    if let Some(reply) = &message.reply {
        let _ = writeln!(out, "reply_to: {}", reply.id);
    }
    if !message.reactions.is_empty() {
        let mut reactions = Vec::new();
        for (emoji, names) in &message.reactions {
            reactions.push(format!("{emoji}:{}", names.len()));
        }
        let _ = writeln!(out, "reactions: {}", reactions.join(","));
    }
    let _ = writeln!(out, "---");
    out.push_str(&render_message_body(message));
    out
}

/// Escape a name for the final path component while keeping it readable.
pub fn display_name(value: &str, fallback: &str) -> String {
    if value.trim().is_empty() {
        fallback.to_owned()
    } else {
        value.to_owned()
    }
}
