//! Diff authorized wire tails after projection and delivery validation.
use axum::extract::ws::Utf8Bytes;
use blake2::{Blake2s256, Digest};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

#[derive(Clone, Default)]
pub(crate) struct Tails(HashMap<String, Arc<Tail>>);

#[derive(Default)]
struct Tail {
    revision: u64,
    messages: BTreeMap<u64, [u8; 32]>,
}

#[derive(Deserialize)]
struct MessageCoordinates<'a> {
    sequence: u64,
    private_id: Option<&'a str>,
}

#[derive(Deserialize)]
struct Revision {
    revision: u64,
}

#[derive(Deserialize)]
struct Room<'a> {
    id: &'a str,
    name: &'a str,
    #[serde(borrow)]
    messages: Vec<&'a RawValue>,
}

#[derive(Deserialize)]
struct Private<'a> {
    id: &'a str,
}

#[derive(Deserialize)]
struct Snapshot<'a> {
    #[serde(borrow)]
    rooms: Vec<Room<'a>>,
    #[serde(borrow)]
    direct: Vec<&'a RawValue>,
    #[serde(borrow)]
    private_access: HashMap<&'a str, Private<'a>>,
    #[serde(borrow)]
    unread: HashMap<&'a str, Revision>,
}

#[derive(Deserialize)]
struct Conversation<'a> {
    view: &'a str,
    id: &'a str,
    unread: &'a RawValue,
    #[serde(borrow)]
    messages: Vec<&'a RawValue>,
    message_display_names: Option<&'a RawValue>,
    name_colors: Option<&'a RawValue>,
}

#[derive(Serialize)]
struct Delta<'a> {
    kind: &'static str,
    view: &'a str,
    id: &'a str,
    base_revision: u64,
    removed: Vec<u64>,
    upsert: Vec<&'a RawValue>,
    unread: &'a RawValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_display_names: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name_colors: Option<&'a RawValue>,
}

fn digest(message: &RawValue) -> [u8; 32] {
    Blake2s256::digest(message.get().as_bytes()).into()
}

impl Tails {
    pub(super) fn estimated_bytes(&self) -> usize {
        self.0
            .iter()
            .map(|(id, tail)| 128 + id.len() + 96 * tail.messages.len())
            .sum()
    }

    pub(crate) fn encode(&mut self, frame: Utf8Bytes) -> Utf8Bytes {
        #[derive(Deserialize)]
        struct Kind<'a> {
            kind: &'a str,
        }
        let raw = frame.as_str();
        match serde_json::from_str::<Kind<'_>>(raw).map(|header| header.kind) {
            Ok("snapshot") => {
                if let Ok(snapshot) = serde_json::from_str(raw) {
                    self.reset(snapshot);
                }
            }
            Ok("conversation") => {
                if let Ok(conversation) = serde_json::from_str(raw)
                    && let Some(delta) = self.conversation(conversation, frame.len())
                {
                    return delta.into();
                }
            }
            _ => {}
        }
        frame
    }

    fn reset(&mut self, snapshot: Snapshot<'_>) {
        self.0.clear();
        let mut direct = HashMap::<&str, Tail>::new();
        for message in snapshot.direct {
            if let Ok(coordinates) = serde_json::from_str::<MessageCoordinates<'_>>(message.get())
                && let Some(id) = coordinates.private_id
            {
                direct
                    .entry(id)
                    .or_default()
                    .messages
                    .insert(coordinates.sequence, digest(message));
            }
        }
        for (view, access) in snapshot.private_access {
            if let Some(unread) = snapshot.unread.get(view) {
                let mut tail = direct.remove(access.id).unwrap_or_default();
                tail.revision = unread.revision;
                self.0.insert(access.id.to_owned(), Arc::new(tail));
            }
        }
        for room in snapshot.rooms {
            if let Some(unread) = snapshot.unread.get(room.name) {
                let messages: BTreeMap<u64, [u8; 32]> = room
                    .messages
                    .into_iter()
                    .filter_map(|message| {
                        let coordinates =
                            serde_json::from_str::<MessageCoordinates<'_>>(message.get()).ok()?;
                        Some((coordinates.sequence, digest(message)))
                    })
                    .collect();
                self.0.insert(
                    room.id.to_owned(),
                    Arc::new(Tail {
                        revision: unread.revision,
                        messages,
                    }),
                );
            }
        }
    }

    fn conversation(&mut self, frame: Conversation<'_>, full_bytes: usize) -> Option<String> {
        let revision = serde_json::from_str::<Revision>(frame.unread.get())
            .ok()?
            .revision;
        let previous = self.0.get(frame.id);
        let mut next = Tail {
            revision,
            messages: BTreeMap::new(),
        };
        let mut upsert = Vec::new();
        for message in frame.messages {
            let coordinates = serde_json::from_str::<MessageCoordinates<'_>>(message.get()).ok()?;
            let hash = digest(message);
            if previous.and_then(|tail| tail.messages.get(&coordinates.sequence)) != Some(&hash) {
                upsert.push(message);
            }
            next.messages.insert(coordinates.sequence, hash);
        }
        let delta = previous
            .filter(|previous| previous.revision < revision)
            .and_then(|previous| {
                let removed: Vec<u64> = previous
                    .messages
                    .keys()
                    .filter(|sequence| !next.messages.contains_key(sequence))
                    .copied()
                    .collect();
                let encoded = serde_json::to_string(&Delta {
                    kind: "conversation_delta",
                    view: frame.view,
                    id: frame.id,
                    base_revision: previous.revision,
                    removed,
                    upsert,
                    unread: frame.unread,
                    message_display_names: frame.message_display_names,
                    name_colors: frame.name_colors,
                })
                .ok()?;
                (encoded.len() < full_bytes).then_some(encoded)
            });
        self.0.insert(frame.id.to_owned(), Arc::new(next));
        delta
    }
}
