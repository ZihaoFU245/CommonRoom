use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageInput {
    pub conversation_id: String,
    pub text: String,
    pub reply_to: Option<String>,
    #[serde(default = "default_markdown")]
    pub markdown: bool,
}

fn default_markdown() -> bool {
    true
}

pub struct SendResult {
    pub message: crate::engine::Message,
    pub replayed: bool,
}

/// v2 snapshot wrapper: the shared browser projection stays byte-compatible
/// with conversation frames so socket deltas can diff identical message JSON.
#[derive(Serialize)]
pub struct SnapshotV2<'a> {
    #[serde(flatten)]
    pub snapshot: &'a crate::engine::Snapshot,
    pub account: Account,
    pub credential: serde_json::Value,
    pub conversations: Vec<Conversation>,
    pub server_instance: &'a str,
}

#[derive(Clone, Serialize)]
pub struct Account {
    pub id: String,
    pub username: String,
}
#[derive(Clone, Serialize)]
pub struct Conversation {
    pub id: String,
    pub view: String,
    pub permissions: Permissions,
    pub members: Vec<String>,
    pub unread: Option<crate::engine::Unread>,
    pub content_revision: u64,
}
#[derive(Clone, Serialize)]
pub struct Permissions {
    pub send: bool,
    pub reply: bool,
    pub react: bool,
}

pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
}

/// Compact stable-ID directory retained as an optional convenience alongside
/// the shared browser projection. Browser rooms/direct remain the canonical
/// source for deltas, history cursors and resume.
pub(crate) fn conversation_summaries(snapshot: &crate::engine::Snapshot) -> Vec<Conversation> {
    let permits =
        |permissions: &[String], commands: &[crate::commands::Command], operation: &str| {
            match operation {
                "send" => permissions.iter().any(|value| value == "w:message.create"),
                "reply" => {
                    permissions.iter().any(|value| value == "w:message.create")
                        && commands.iter().any(|command| command.name == "/reply")
                }
                "react" => {
                    permissions.iter().any(|value| value == "w:message.react")
                        && commands.iter().any(|command| command.name == "/react")
                }
                _ => false,
            }
        };
    let mut conversations =
        Vec::with_capacity(snapshot.rooms.len() + snapshot.private_access.len());
    for room in &snapshot.rooms {
        let unread = snapshot.unread.get(&room.name);
        conversations.push(Conversation {
            id: room.id.clone(),
            view: room.name.clone(),
            permissions: Permissions {
                send: permits(&room.permissions, &room.commands, "send"),
                reply: permits(&room.permissions, &room.commands, "reply"),
                react: permits(&room.permissions, &room.commands, "react"),
            },
            members: room.members.iter().cloned().collect(),
            unread: unread.cloned(),
            content_revision: unread.map_or(0, |unread| unread.revision),
        });
    }
    for (view, access) in &snapshot.private_access {
        let unread = snapshot.unread.get(view);
        let peer = view
            .strip_prefix("@direct:")
            .map(str::to_owned)
            .or_else(|| {
                view.strip_prefix("@private:").map(|pair| {
                    pair.split(':')
                        .find(|name| *name != snapshot.username)
                        .or_else(|| pair.split(':').next())
                        .unwrap_or_default()
                        .to_owned()
                })
            });
        conversations.push(Conversation {
            id: access.id.clone(),
            view: view.clone(),
            permissions: Permissions {
                send: permits(&access.permissions, &access.commands, "send"),
                reply: permits(&access.permissions, &access.commands, "reply"),
                react: permits(&access.permissions, &access.commands, "react"),
            },
            members: peer.into_iter().collect(),
            unread: unread.cloned(),
            content_revision: unread.map_or(0, |unread| unread.revision),
        });
    }
    conversations
}
// An explicit projection insulates bot fields from browser/model additions.
pub(crate) fn message_json(m: &crate::engine::Message) -> serde_json::Value {
    let mut message = serde_json::json!({"id":m.id,"from":m.from,"author_id":m.author_id,"text":m.text,
        "markdown":m.markdown,"edited":m.edited,"time":m.time,"sequence":m.sequence,
        "reply":m.reply.as_ref().map(|r| serde_json::json!({"id":r.id,"from":r.from,"text":r.text})),"mentions":m.mentions,"reactions":m.reactions});
    if m.mention_all {
        message["mention_all"] = true.into();
    }
    message
}

pub(crate) struct Receipt {
    pub digest: String,
    pub sequence: u64,
}

pub(crate) const RECEIPT_TTL: u64 = 86400;
pub(crate) const RECEIPT_LIMIT: usize = 4096;

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Registration {
    pub tokens: BTreeMap<String, Credential>,
    #[serde(default)]
    pub owner_id: Option<String>,
}
impl Registration {
    pub(crate) fn remove_expired_workers(&mut self, now: u64) {
        self.tokens.retain(|_, credential| {
            credential.kind != CredentialKind::Worker
                || credential.expires.is_none_or(|expires| expires > now)
        });
    }

    /// Revokes every worker credential, including expired ones, and returns
    /// their IDs. Issuer credentials manage the account and are retained.
    pub(crate) fn remove_workers(&mut self) -> Vec<String> {
        let mut revoked = Vec::new();
        self.tokens.retain(|id, credential| {
            let worker = credential.kind == CredentialKind::Worker;
            if worker {
                revoked.push(id.clone());
            }
            !worker
        });
        revoked
    }
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CredentialKind {
    Issuer,
    Worker,
}

#[derive(Clone, Serialize)]
pub struct CredentialHint {
    pub id: String,
    pub bot: String,
    pub label: String,
    pub kind: CredentialKind,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Credential {
    pub kind: CredentialKind,
    pub label: String,
    pub digest: String,
    pub created: u64,
    #[serde(default)]
    pub expires: Option<u64>,
    #[serde(default)]
    pub conversations: Option<std::collections::BTreeSet<String>>,
    #[serde(default)]
    pub operations: Option<std::collections::BTreeSet<String>>,
}

pub(crate) fn validate(data: &crate::engine::Data) -> Result<(), String> {
    let mut digests = std::collections::BTreeSet::new();
    for (id, registration) in &data.bots {
        if registration
            .owner_id
            .as_ref()
            .is_some_and(|owner| !data.users.values().any(|account| &account.id == owner))
        {
            return Err("Invalid bot owner.".into());
        }
        if !data.users.values().any(|account| account.id == *id) || registration.tokens.len() > 8 {
            return Err("Invalid bot registration.".into());
        }
        let mut labels = std::collections::BTreeSet::new();
        for (token_id, token) in &registration.tokens {
            if uuid::Uuid::parse_str(token_id).is_err()
                || token.label.is_empty()
                || token.expires.is_some_and(|at| at > 9_007_199_254_740_991)
                || token
                    .conversations
                    .as_ref()
                    .is_some_and(|ids| ids.iter().any(|id| !valid_id(id)))
                || token.operations.as_ref().is_some_and(|ops| {
                    ops.is_empty() || ops.iter().any(|op| !OPERATIONS.contains(&op.as_str()))
                })
                || match token.kind {
                    CredentialKind::Issuer => {
                        token.conversations.is_some() || token.operations.is_some()
                    }
                    CredentialKind::Worker => token.expires.is_none() || token.operations.is_none(),
                }
                || token.digest.len() != 64
                || !token.digest.bytes().all(|b| b.is_ascii_hexdigit())
                || !digests.insert(&token.digest)
                || !labels.insert(&token.label)
            {
                return Err("Invalid bot credential metadata.".into());
            }
        }
    }
    Ok(())
}

/// Bot-only lookup tables, rebuilt after metadata commits, never per heartbeat.
#[derive(Default)]
pub(crate) struct Index {
    pub accounts: std::collections::HashMap<String, String>,
    pub credentials: std::collections::HashMap<String, (String, String)>,
    pub conversations: std::collections::HashMap<String, String>,
}
impl Index {
    pub fn build(data: &crate::engine::Data) -> Self {
        Self {
            accounts: data
                .users
                .iter()
                .map(|(name, a)| (a.id.clone(), name.clone()))
                .collect(),
            credentials: data
                .bots
                .iter()
                .flat_map(|(account, r)| {
                    r.tokens
                        .iter()
                        .map(move |(id, c)| (c.digest.clone(), (account.clone(), id.clone())))
                })
                .collect(),
            conversations: data
                .rooms
                .iter()
                .map(|(name, r)| (r.id.clone(), name.clone()))
                .chain(
                    data.private
                        .iter()
                        .map(|(key, c)| (c.id.clone(), format!("@private:{key}"))),
                )
                .collect(),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CredentialInput {
    pub label: String,
    pub expires: u64,
    #[serde(deserialize_with = "required_scope")]
    pub conversations: Option<std::collections::BTreeSet<String>>,
    pub operations: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub replace: Option<String>,
}
// Serde normally treats a missing Option as None; this adapter requires the key
// while still accepting an explicit null for account-wide delegation.
fn required_scope<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<std::collections::BTreeSet<String>>, D::Error> {
    Option::deserialize(deserializer)
}

pub(crate) const OPERATIONS: &[&str] = &[
    "read",
    "send",
    "react",
    "read_ack",
    "activity",
    "config",
    "commands",
    "media_upload",
    "library",
    "profile",
    "create",
];
#[derive(Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub(crate) enum ConversationInput {
    #[serde(rename = "room")]
    Room { name: String },
    #[serde(rename = "direct")]
    Direct { username: String },
}

pub(crate) fn message_digest(input: &MessageInput) -> Result<String, super::error::Error> {
    let canonical = serde_json::to_string(&(
        &input.conversation_id,
        input.text.trim(),
        &input.reply_to,
        input.markdown,
    ))
    .map_err(super::error::Error::storage)?;
    Ok(super::digest(&canonical))
}
