use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Account {
    pub hash: String,
    pub id: String,
    pub disabled: bool,
    /// Two-level override tree: @global root and sparse stable-room-ID branches.
    /// Inherited/default values are resolved on reads, never copied into branches.
    #[serde(default)]
    pub metadata: BTreeMap<String, BTreeMap<String, String>>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub from: String,
    pub author_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub private_id: String,
    pub to: Option<String>,
    pub text: String,
    #[serde(default)]
    pub markdown: bool,
    #[serde(default)]
    pub edited: bool,
    pub time: u64,
    pub sequence: u64,
    #[serde(default)]
    pub reactions: BTreeMap<String, BTreeSet<String>>,
    pub reply: Option<Reply>,
    pub mentions: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mention_all: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub from_bot: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mentions_bot: bool,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Reply {
    pub id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub author_id: String,
    pub from: String,
    pub text: String,
    /// Quotes saved before this field existed decode as zero (unknown).
    #[serde(default)]
    pub sequence: u64,
    /// First managed image attachment in the quoted message, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    /// SVG links use the same non-raster loading path as in the transcript.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub media_svg: bool,
}
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Room {
    pub id: String,
    pub owner_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    pub members: BTreeSet<String>,
    pub revision: u64,
}
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct PrivateChat {
    pub id: String,
    pub revision: u64,
}
#[derive(Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct Data {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) invites: BTreeMap<String, super::invites::Invite>,
    pub bots: BTreeMap<String, crate::bots::models::Registration>,
    #[serde(default)]
    pub users: BTreeMap<String, Account>,
    #[serde(default)]
    pub rooms: BTreeMap<String, Room>,
    #[serde(default)]
    pub private: BTreeMap<String, PrivateChat>,
    #[serde(default)]
    pub next_sequence: u64,
    #[serde(default)]
    pub sessions: BTreeMap<String, Session>,
    #[serde(default, skip_serializing_if = "std::collections::VecDeque::is_empty")]
    pub(super) revoked_devices: std::collections::VecDeque<(String, u64)>,
    pub policy: super::authorization::Policy,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Session {
    pub username: String,
    pub expires: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) keep_logged_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) last_active_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) push: Option<crate::push::Subscription>,
}
impl Session {
    pub(crate) fn offline_expires(&self, at: u64, lease_seconds: u64) -> u64 {
        self.expires.min(at.saturating_add(lease_seconds))
    }
}
#[derive(Clone, Serialize)]
pub struct RoomView {
    pub display_names: BTreeMap<String, String>,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    pub owner: String,
    pub permissions: Vec<String>,
    pub commands: Vec<crate::commands::Command>,
    pub name: String,
    pub members: BTreeSet<String>,
    pub messages: super::history::MessagePage,
    pub is_member: bool,
    pub can_mention_all: bool,
    pub can_add_members: bool,
    pub can_kick_members: bool,
    pub can_rename_room: bool,
    pub can_leave_room: bool,
    pub can_delete_room: bool,
    pub can_clean_history: bool,
    /// Room-scoped color overrides; the snapshot's global `colors` apply otherwise.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
}
#[derive(Clone, Serialize)]
pub struct Unread {
    pub count: usize,
    pub first: Option<u64>,
    pub through: u64,
    pub oldest: u64,
    pub revision: u64,
}
#[derive(Serialize)]
pub struct History {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_display_names: Option<super::display_names::MessageDisplayNames>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_colors: Option<super::colors::MessageColors>,
    pub view: String,
    pub messages: super::history::MessagePage,
    pub revision: u64,
    pub has_before: bool,
    pub has_after: bool,
}
#[derive(Clone, Serialize)]
pub struct Access {
    pub id: String,
    pub permissions: Vec<String>,
    pub commands: Vec<crate::commands::Command>,
}
#[derive(Clone, Serialize)]
pub struct SyncVersion {
    pub instance: String,
    pub revision: u64,
}
#[derive(Clone, Serialize)]
pub struct Snapshot {
    pub display_name_version: String,
    pub display_names: BTreeMap<String, String>,
    pub preferences: BTreeMap<String, String>,
    pub bot_status_preference: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub color_version: String,
    pub sync: SyncVersion,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
    pub kind: &'static str,
    pub username: String,
    pub groups: Vec<String>,
    pub user_groups: BTreeMap<String, Vec<String>>,
    pub permissions: Vec<String>,
    pub account_access: Access,
    pub private_access: BTreeMap<String, Access>,
    pub private_permissions: Vec<String>,
    pub private_commands: Vec<crate::commands::Command>,
    pub policy_revision: u64,
    pub admin: bool,
    pub users: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bots: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bot_credentials: Vec<crate::bots::models::CredentialHint>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub invite_hints: BTreeMap<String, u64>,
    pub avatars: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub colors: BTreeMap<String, String>,
    pub online: Vec<String>,
    pub rooms: Vec<RoomView>,
    pub direct: Vec<Message>,
    pub private_peers: Vec<String>,
    pub commands: Vec<crate::commands::Command>,
    pub available_rooms: Vec<String>,
    pub unread: BTreeMap<String, Unread>,
}

#[cfg(test)]
mod tests {
    use super::Reply;

    #[test]
    fn reply_quotes_saved_before_sequence_decode_as_zero() -> Result<(), serde_json::Error> {
        let reply: Reply = serde_json::from_str(r#"{"id":"one","from":"alice","text":"hello"}"#)?;
        assert_eq!(reply.sequence, 0);
        assert_eq!(reply.media_id, None);
        Ok(())
    }
}
