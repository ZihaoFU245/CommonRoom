//! Domain metadata projection and resolved-key changes. No backend SQL lives here.
use super::*;
use database::{MetadataOp, MetadataSnapshot, MetadataWrite};

// Keep the existing JSON representation while borrowing metadata directly.
#[derive(serde::Serialize)]
pub(super) struct RoomMetadata<'a> {
    id: &'a str,
    owner_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar: Option<&'a str>,
    members: &'a BTreeSet<String>,
    messages: &'static [Message],
    revision: u64,
}
#[derive(serde::Serialize)]
pub(super) struct PrivateMetadata<'a> {
    id: &'a str,
    messages: &'static [Message],
    revision: u64,
}
pub(super) fn room_metadata(room: &Room) -> RoomMetadata<'_> {
    RoomMetadata {
        id: &room.id,
        owner_id: &room.owner_id,
        avatar: room.avatar.as_deref(),
        members: &room.members,
        messages: &[],
        revision: 0,
    }
}
pub(super) fn private_metadata(chat: &PrivateChat) -> PrivateMetadata<'_> {
    PrivateMetadata {
        id: &chat.id,
        messages: &[],
        revision: 0,
    }
}
#[derive(serde::Serialize)]
struct PolicyMetadata<'a> {
    revision: u64,
    assignments: &'a [authorization::Assignment],
    grants: &'a [authorization::Grant],
    media_revocations: &'a BTreeMap<String, BTreeSet<String>>,
    audit: &'static [authorization::Audit],
}
#[derive(serde::Serialize)]
struct StateMetadata<'a> {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    invites: &'a BTreeMap<String, invites::Invite>,
    bots: &'a BTreeMap<String, crate::bots::models::Registration>,
    #[serde(skip_serializing_if = "VecDeque::is_empty")]
    revoked_devices: &'a VecDeque<(String, u64)>,
    policy: PolicyMetadata<'a>,
}
pub(super) fn state_json(data: &Data) -> Result<String, EngineError> {
    state_json_with_revocations(data, &data.revoked_devices)
}

pub(in crate::engine) fn state_json_with_revocations(
    data: &Data,
    revoked_devices: &VecDeque<(String, u64)>,
) -> Result<String, EngineError> {
    let metadata = StateMetadata {
        bots: &data.bots,
        invites: &data.invites,
        revoked_devices,
        policy: PolicyMetadata {
            revision: data.policy.revision,
            assignments: &data.policy.assignments,
            grants: &data.policy.grants,
            media_revocations: &data.policy.media_revocations,
            audit: &[],
        },
    };
    Ok(serde_json::to_string(&metadata)?)
}
pub(super) fn push_state(batch: &mut MetadataWrite<'_>, data: &Data) -> Result<(), EngineError> {
    batch.operations.push(MetadataOp::State {
        json: state_json(data)?,
    });
    Ok(())
}
fn apply_entities(snapshot: MetadataSnapshot, data: &mut Data) -> Result<(), EngineError> {
    data.next_sequence = snapshot.sequence;
    for row in snapshot.entities {
        let database::EntityRow {
            kind,
            key,
            json,
            revision,
        } = row;
        match kind.as_str() {
            "account" => {
                data.users.insert(key.clone(), serde_json::from_str(&json)?);
            }
            "session" => {
                data.sessions
                    .insert(key.clone(), serde_json::from_str(&json)?);
            }
            "room" => {
                let mut room: Room = serde_json::from_str(&json)?;
                room.revision = revision;
                data.rooms.insert(key.clone(), room);
            }
            "private" => {
                let mut chat: PrivateChat = serde_json::from_str(&json)?;
                chat.revision = revision;
                data.private.insert(key.clone(), chat);
            }
            _ => return Err(EngineError::unavailable("Unknown stored entity kind.")),
        }
    }
    data.policy.audit = snapshot
        .audit
        .iter()
        .map(|raw| serde_json::from_str(raw).map_err(EngineError::from))
        .collect::<Result<_, _>>()?;
    Ok(())
}
#[cfg(test)]
pub(in crate::engine) fn load_entities(
    db: &Connection,
    data: &mut Data,
) -> Result<(), EngineError> {
    apply_entities(db.metadata_snapshot()?, data)
}
#[cfg(test)]
pub(super) fn write_audit<'a>(batch: &mut MetadataWrite<'a>, data: &'a Data) {
    batch.operations.push(MetadataOp::Audit(&data.policy.audit));
}
pub(super) fn write_map_delta<T: serde::Serialize + PartialEq>(
    batch: &mut MetadataWrite<'_>,
    kind: &'static str,
    values: &BTreeMap<String, T>,
    before: Option<&BTreeMap<String, T>>,
) -> Result<(), EngineError> {
    write_map_keys(batch, kind, values, before, None)
}
fn write_map_keys<T: serde::Serialize + PartialEq>(
    batch: &mut MetadataWrite<'_>,
    kind: &'static str,
    values: &BTreeMap<String, T>,
    before: Option<&BTreeMap<String, T>>,
    keys: Option<&BTreeSet<String>>,
) -> Result<(), EngineError> {
    let Some(before) = before else {
        return Ok(());
    };
    if let Some(keys) = keys {
        for key in keys {
            match (values.get(key), before.get(key)) {
                (Some(value), old) if Some(value) != old => batch.entity(kind, key, value)?,
                (None, Some(_)) => batch.operations.push(MetadataOp::RemoveEntity {
                    kind,
                    key: key.clone(),
                }),
                _ => {}
            }
        }
        return Ok(());
    }
    for (key, value) in values {
        if before.get(key) != Some(value) {
            batch.entity(kind, key, value)?;
        }
    }
    for key in before.keys().filter(|key| !values.contains_key(*key)) {
        batch.operations.push(MetadataOp::RemoveEntity {
            kind,
            key: key.clone(),
        });
    }
    Ok(())
}
#[cfg(test)]
pub(super) fn write_delta_view<'a>(
    batch: &mut MetadataWrite<'a>,
    data: &'a Data,
    before: changes::DataView<'_>,
) -> Result<(), EngineError> {
    write_delta_entities(batch, data, before)?;
    write_audit(batch, data);
    Ok(())
}
pub(super) fn write_delta_entities(
    batch: &mut MetadataWrite<'_>,
    data: &Data,
    before: changes::DataView<'_>,
) -> Result<(), EngineError> {
    write_map_keys(
        batch,
        "account",
        &data.users,
        before.users,
        before.keys.map(|keys| &keys.users),
    )?;
    write_map_keys(
        batch,
        "session",
        &data.sessions,
        before.sessions,
        before.keys.map(|keys| &keys.sessions),
    )?;
    let previous_rooms = before.rooms.unwrap_or(&data.rooms);
    let previous_private = before.private.unwrap_or(&data.private);
    for (kind, selected) in [
        ("room", before.rooms.is_some()),
        ("private", before.private.is_some()),
    ] {
        if !selected {
            continue;
        }
        let keys: BTreeSet<&String> = if let Some(keys) = before.keys {
            if kind == "room" {
                keys.rooms.iter().collect()
            } else {
                keys.private.iter().collect()
            }
        } else if kind == "room" {
            data.rooms.keys().chain(previous_rooms.keys()).collect()
        } else {
            data.private.keys().chain(previous_private.keys()).collect()
        };
        let current_ids: BTreeSet<&str> = keys
            .iter()
            .filter_map(|key| {
                if kind == "room" {
                    data.rooms.get(*key).map(|room| room.id.as_str())
                } else {
                    data.private.get(*key).map(|chat| chat.id.as_str())
                }
            })
            .collect();
        for key in keys {
            let (current, previous) = if kind == "room" {
                (
                    data.rooms
                        .get(key)
                        .map(|room| (room.id.as_str(), room.revision)),
                    previous_rooms
                        .get(key)
                        .map(|room| (room.id.as_str(), room.revision)),
                )
            } else {
                (
                    data.private
                        .get(key)
                        .map(|chat| (chat.id.as_str(), chat.revision)),
                    previous_private
                        .get(key)
                        .map(|chat| (chat.id.as_str(), chat.revision)),
                )
            };
            let changed = if kind == "room" {
                data.rooms.get(key).map(|room| {
                    (
                        &room.id,
                        &room.owner_id,
                        &room.members,
                        &room.avatar,
                        room.revision,
                    )
                }) != previous_rooms.get(key).map(|room| {
                    (
                        &room.id,
                        &room.owner_id,
                        &room.members,
                        &room.avatar,
                        room.revision,
                    )
                })
            } else {
                current != previous
            };
            if !changed {
                continue;
            }
            if let Some((_, revision)) = current {
                if kind == "room" {
                    if let Some(room) = data.rooms.get(key) {
                        batch.entity(kind, key, &room_metadata(room))?;
                    }
                } else if let Some(chat) = data.private.get(key) {
                    batch.entity(kind, key, &private_metadata(chat))?;
                }
                batch.operations.push(MetadataOp::Revision {
                    expected: previous.map_or(0, |(_, revision)| revision),
                    kind,
                    key: key.clone(),
                    revision,
                });
            } else if let Some((id, _)) = previous {
                if !current_ids.contains(id) {
                    batch.operations.push(MetadataOp::RemoveMessages {
                        conversation: id.into(),
                    });
                }
                batch.operations.push(MetadataOp::RemoveEntity {
                    kind,
                    key: key.clone(),
                });
            }
        }
    }
    if let Some(previous_users) = before.users {
        for (_, account) in previous_users.iter().filter(|(name, old)| {
            data.users
                .get(*name)
                .is_none_or(|current| current.id != old.id)
                && !data.users.values().any(|current| current.id == old.id)
        }) {
            batch.operations.push(MetadataOp::RemoveAccountReceipts {
                account: account.id.clone(),
            });
        }
    }
    if data.policy.revision != before.policy.revision
        || data.policy.assignments != before.policy.assignments
        || data.policy.grants != before.policy.grants
        || data.policy.media_revocations != before.policy.media_revocations
        || before.invites.is_some_and(|previous| {
            before.keys.map_or_else(
                || &data.invites != previous,
                |keys| {
                    keys.invites
                        .iter()
                        .any(|id| data.invites.get(id) != previous.get(id))
                },
            )
        })
        || before.bots.is_some_and(|previous| {
            before.keys.map_or_else(
                || &data.bots != previous,
                |keys| {
                    keys.bots
                        .iter()
                        .any(|key| data.bots.get(key) != previous.get(key))
                },
            )
        })
    {
        push_state(batch, data)?;
    }
    // A conversation rename changes the entity key but keeps its id. SQLite
    // enforces the unique conversation-id index per statement even inside a
    // transaction, so remove the old key before upserting the renamed row.
    batch
        .operations
        .sort_by_key(|operation| !matches!(operation, MetadataOp::RemoveEntity { .. }));
    Ok(())
}
pub(super) type ReadPositions = BTreeMap<String, BTreeMap<String, u64>>;
pub(super) struct StoredMetadata {
    pub(in crate::engine) data: Data,
    pub(in crate::engine) authorization: authorization::CompiledPolicy,
    pub(in crate::engine) positions: ReadPositions,
}

impl StoredMetadata {
    pub(super) fn load(db: &Connection) -> Result<Self, EngineError> {
        Self::decode(db.metadata_snapshot()?, db.cursor_rows()?)
    }

    pub(super) fn decode(
        snapshot: MetadataSnapshot,
        cursors: database::CursorRows,
    ) -> Result<Self, EngineError> {
        let data = data_from_snapshot(snapshot)?;
        crate::bots::models::validate(&data).map_err(EngineError::unavailable)?;
        let authorization =
            authorization::CompiledPolicy::compile(&data).map_err(EngineError::unavailable)?;
        let mut positions = ReadPositions::new();
        for (user, view, through) in cursors {
            positions.entry(user).or_default().insert(view, through);
        }
        Ok(Self {
            data,
            authorization,
            positions,
        })
    }
}

pub(in crate::engine) fn data_from_snapshot(
    snapshot: MetadataSnapshot,
) -> Result<Data, EngineError> {
    let mut data: Data = serde_json::from_str(&snapshot.state)?;
    // Retired commands have no grant bit. Normalize old records when loaded.
    for grant in &mut data.policy.grants {
        grant
            .permissions
            .retain(|name| !matches!(name.as_str(), "/console" | "/configs"));
    }
    data.policy
        .grants
        .retain(|grant| !grant.permissions.is_empty());
    apply_entities(snapshot, &mut data)?;
    Ok(data)
}
