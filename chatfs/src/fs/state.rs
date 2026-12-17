use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Instant, SystemTime};

use rustix::process::{getegid, geteuid};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

use crate::api::client::ApiClient;
use crate::api::types::{Conversation, MediaInfo, Message, Snapshot, unix_seconds};
use crate::config::Config;
use crate::error::{Error, Result};
use crate::fs::tree::{Scope, SettingKind, Tree};

type CommandRefresh = Arc<tokio::sync::Mutex<Instant>>;

pub const MAX_TRANSCRIPT: usize = 2000;
pub const MAX_STDIN: usize = 1024 * 1024;
pub const MAX_ATTACHMENT: u64 = 512 * 1024 * 1024;
pub const ACTION_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(2500);
pub(crate) const DOWNLOAD_CHUNK: u64 = 512 * 1024;

#[derive(Clone)]
pub struct ChatFs {
    pub inner: Arc<Inner>,
}

pub struct Inner {
    pub config: Arc<Config>,
    pub api: ApiClient,
    pub runtime: tokio::runtime::Handle,
    pub uid: u32,
    pub gid: u32,
    pub started: SystemTime,
    pub tree: RwLock<Tree>,
    command_refresh: Mutex<HashMap<u64, CommandRefresh>>,
    pub snapshot: RwLock<Option<Arc<Snapshot>>>,
    snapshot_install: tokio::sync::Mutex<()>,
    pub rooms: Mutex<HashMap<String, Arc<tokio::sync::Mutex<RoomState>>>>,
    pub room_names: Mutex<HashMap<String, String>>,
    pub presence: RwLock<BTreeSet<String>>,
    pub opens: Mutex<HashMap<u64, OpenHandle>>,
    pub next_fh: AtomicU64,
    pub downloads: Mutex<HashMap<String, Arc<tokio::sync::Mutex<DownloadState>>>>,
    #[cfg(target_os = "macos")]
    pub quota_snapshot: tokio::sync::Mutex<Option<(Instant, Vec<u8>)>>,
    pub media_meta: Mutex<HashMap<String, MediaInfo>>,
    pub write_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub pending: Mutex<HashMap<String, Pending>>,
    pub state_dir: PathBuf,
    download_dir: PathBuf,
    _state_lock: Option<std::fs::File>,
    pub events: EventHub,
    pub connected: AtomicBool,
    pub runtime_dir: PathBuf,
    pub control_socket: PathBuf,
    pub event_socket: PathBuf,
    pub executable: PathBuf,
    pub mountpoint: PathBuf,
    pub resync_generation: AtomicU64,
    /// Conversations whose first frame in the current WebSocket session is a
    /// baseline tail, not a stream of new-message events.
    pub event_baseline: Mutex<Option<std::collections::HashSet<String>>>,
    /// Last observed unread count per conversation. Used to publish an
    /// `unread` event only when the count changes, including when it drops to
    /// zero after a read.
    pub unread_counts: Mutex<HashMap<String, u64>>,
}

#[derive(Default)]
pub struct RoomState {
    pub tail: Option<Tail>,
    pub loading: bool,
}

pub struct Tail {
    pub messages: Vec<Message>,
    pub revision: u64,
    pub has_before: bool,
    pub fetched_at: Instant,
}

pub enum OpenKind {
    Body(Arc<tokio::sync::Mutex<super::body::BodyHandle>>),
    Static {
        data: Vec<u8>,
    },
    Attachment {
        info: MediaInfo,
    },
    Setting {
        scope: Scope,
        kind: SettingKind,
        buffer: Vec<u8>,
        dirty: bool,
        valid: bool,
        uncertain: bool,
    },
}

pub struct OpenHandle {
    pub ino: u64,
    pub conversation: Option<String>,
    pub kind: OpenKind,
    pub generation: u64,
}

pub struct DownloadState {
    pub info: MediaInfo,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pending {
    pub key: String,
    pub description: String,
    pub since: u64,
    pub deadline: u64,
    #[serde(default)]
    pub operation: PendingOperation,
}

fn default_markdown() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PendingOperation {
    #[default]
    Unknown,
    Send {
        conversation: String,
        text: String,
        #[serde(default)]
        reply_to: Option<String>,
        #[serde(default = "default_markdown")]
        markdown: bool,
    },
    Command {
        conversation: Option<String>,
        command: String,
    },
    Reaction {
        conversation: String,
        message: String,
        emoji: String,
        active: bool,
    },
}

impl Pending {
    pub fn replayable_at(&self, now: u64) -> bool {
        // Leave a margin inside the server's 24-hour receipt lifetime.
        matches!(
            self.operation,
            PendingOperation::Send { .. } | PendingOperation::Command { .. }
        ) && now
            .checked_sub(self.since)
            .is_some_and(|age| age < 23 * 60 * 60)
    }
}

#[derive(Clone)]
pub struct EventHub {
    lines: broadcast::Sender<String>,
    upstream: broadcast::Sender<String>,
}

impl EventHub {
    pub fn new() -> Self {
        let (lines, _) = broadcast::channel(512);
        let (upstream, _) = broadcast::channel(256);
        Self { lines, upstream }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<String> {
        self.lines.subscribe()
    }

    pub fn subscribe_upstream(&self) -> broadcast::Receiver<String> {
        self.upstream.subscribe()
    }

    pub fn publish(&self, line: impl Into<String>) {
        let _ = self.lines.send(line.into());
    }

    pub fn publish_upstream(&self, line: impl Into<String>) {
        let _ = self.upstream.send(line.into());
    }
}

impl Default for EventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl ChatFs {
    pub fn new(
        config: Arc<Config>,
        api: ApiClient,
        snapshot: &Snapshot,
        mountpoint: PathBuf,
        runtime_dir: PathBuf,
    ) -> Result<Self> {
        let runtime = tokio::runtime::Handle::current();
        let control_socket = runtime_dir.join("control.sock");
        let event_socket = runtime_dir.join("events.sock");
        let executable = std::env::current_exe().map_err(|error| {
            Error::invalid(format!("cannot locate chatfsd executable: {error}"))
        })?;
        let namespace = PathBuf::from(&config.instance)
            .join(format!(
                "{:016x}",
                crate::fs::paths::fnv1a(config.api_root.as_str().as_bytes())
            ))
            .join(crate::api::types::sanitize_component(&snapshot.account.id));
        let state_dir = crate::config::state_directory().join(&namespace);
        let download_dir = config.download_cache.join(namespace).join(format!(
            "{:016x}",
            crate::fs::paths::fnv1a(mountpoint.as_os_str().as_encoded_bytes())
        ));
        let state_lock = if config.read_only || api.is_user() {
            None
        } else {
            std::fs::create_dir_all(&state_dir)?;
            std::fs::set_permissions(
                &state_dir,
                std::os::unix::fs::PermissionsExt::from_mode(0o700),
            )?;
            let lock = std::fs::File::open(&state_dir)?;
            rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive)
                .map_err(|error| {
                    if error == rustix::io::Errno::WOULDBLOCK {
                        Error::conflict(format!(
                            "another writable mount owns instance `{}`; use a different instance",
                            config.instance
                        ))
                    } else {
                        Error::Io(error.into())
                    }
                })?;
            Some(lock)
        };
        let pending = if config.read_only || api.is_user() {
            HashMap::new()
        } else {
            load_pending(&state_dir)?
        };
        let inner = Inner {
            config,
            api,
            runtime,
            uid: geteuid().as_raw(),
            gid: getegid().as_raw(),
            started: SystemTime::now(),
            tree: RwLock::new(Tree::new()),
            command_refresh: Mutex::new(HashMap::new()),
            snapshot: RwLock::new(None),
            snapshot_install: tokio::sync::Mutex::new(()),
            rooms: Mutex::new(HashMap::new()),
            room_names: Mutex::new(HashMap::new()),
            presence: RwLock::new(BTreeSet::new()),
            opens: Mutex::new(HashMap::new()),
            next_fh: AtomicU64::new(1),
            downloads: Mutex::new(HashMap::new()),
            #[cfg(target_os = "macos")]
            quota_snapshot: tokio::sync::Mutex::new(None),
            media_meta: Mutex::new(HashMap::new()),
            write_locks: Mutex::new(HashMap::new()),
            pending: Mutex::new(pending),
            state_dir,
            download_dir,
            _state_lock: state_lock,
            events: EventHub::new(),
            connected: AtomicBool::new(false),
            runtime_dir,
            control_socket,
            event_socket,
            executable,
            mountpoint,
            resync_generation: AtomicU64::new(1),
            event_baseline: Mutex::new(None),
            unread_counts: Mutex::new(HashMap::new()),
        };
        Ok(Self {
            inner: Arc::new(inner),
        })
    }

    pub fn block_on<F: std::future::Future>(&self, future: F) -> F::Output {
        self.inner.runtime.block_on(future)
    }

    pub fn uid(&self) -> u32 {
        self.inner.uid
    }

    pub fn gid(&self) -> u32 {
        self.inner.gid
    }

    pub fn config(&self) -> &Config {
        &self.inner.config
    }

    pub fn mountpoint(&self) -> &Path {
        &self.inner.mountpoint
    }

    pub fn runtime_dir(&self) -> &Path {
        &self.inner.runtime_dir
    }

    pub fn executable(&self) -> &Path {
        &self.inner.executable
    }

    pub fn snapshot(&self) -> Option<Arc<Snapshot>> {
        self.inner
            .snapshot
            .read()
            .ok()
            .and_then(|value| value.clone())
    }

    pub async fn refresh_snapshot(&self) -> Result<Arc<Snapshot>> {
        let snapshot = match self.inner.api.snapshot().await {
            Ok(snapshot) => Arc::new(snapshot),
            Err(error) => {
                if matches!(error, Error::Forbidden(_)) {
                    self.set_connected(false);
                }
                return Err(error);
            }
        };
        Ok(self.install_snapshot(snapshot).await)
    }

    pub(crate) async fn install_snapshot(&self, snapshot: Arc<Snapshot>) -> Arc<Snapshot> {
        let _install = self.inner.snapshot_install.lock().await;
        {
            let mut guard = self
                .inner
                .snapshot
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(current) = &*guard
                && current
                    .sync
                    .as_ref()
                    .zip(snapshot.sync.as_ref())
                    .is_some_and(|(current, incoming)| {
                        current.instance == incoming.instance
                            && current.revision > incoming.revision
                    })
            {
                return Arc::clone(current);
            }
            *guard = Some(Arc::clone(&snapshot));
            if let Ok(mut refresh) = self.inner.command_refresh.lock() {
                refresh.clear();
            }
        }
        if let Some(browser) = &self.inner.api.browser {
            *browser
                .snapshot
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::clone(&snapshot));
        }
        if self.inner.api.is_user()
            && let Ok(mut counts) = self.inner.unread_counts.lock()
        {
            *counts = snapshot
                .conversations
                .iter()
                .filter_map(|conversation| {
                    Some((conversation.id.clone(), conversation.unread.as_ref()?.count))
                })
                .collect();
        }
        if let Some(bot) = &self.inner.api.bot {
            bot.observe_snapshot(&snapshot);
        }
        self.set_presence(snapshot.online.clone());
        self.seed_rooms(&snapshot).await;
        self.prune_rooms(&snapshot);
        snapshot
    }

    pub(crate) fn require_session(&self) -> Result<()> {
        if let Some(browser) = &self.inner.api.browser {
            browser.require_session()?;
        }
        if let Some(bot) = &self.inner.api.bot {
            bot.require_session()?;
        }
        Ok(())
    }

    pub(crate) fn require_conversation_read(&self, conversation: &str) -> Result<()> {
        self.require_session()?;
        let snapshot = self
            .snapshot()
            .ok_or_else(|| Error::unavailable("account snapshot unavailable"))?;
        let live_expires = self
            .inner
            .api
            .bot
            .as_ref()
            .and_then(|bot| *bot.expires.borrow())
            .or_else(|| {
                snapshot
                    .credential
                    .get("expires")
                    .and_then(serde_json::Value::as_u64)
            });
        if !self.inner.api.can_renew_bot()
            && live_expires.is_some_and(|expires| expires <= unix_seconds())
        {
            return Err(Error::permission("worker credential has expired"));
        }
        if !self.connected() {
            return Err(Error::unavailable("event session is disconnected"));
        }
        if snapshot.conversation(conversation).is_none() {
            return Err(Error::permission(
                "conversation is outside the current account view",
            ));
        }
        Ok(())
    }

    async fn seed_rooms(&self, snapshot: &Snapshot) {
        let slots: Vec<(String, Arc<tokio::sync::Mutex<RoomState>>)> = {
            let mut rooms = self
                .inner
                .rooms
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            snapshot
                .conversations
                .iter()
                .map(|conversation| {
                    let slot =
                        Arc::clone(rooms.entry(conversation.id.clone()).or_insert_with(|| {
                            Arc::new(tokio::sync::Mutex::new(RoomState::default()))
                        }));
                    (conversation.id.clone(), slot)
                })
                .collect()
        };
        for (conversation_id, slot) in slots {
            let Some(conversation) = snapshot.conversation(&conversation_id) else {
                continue;
            };
            let mut state = slot.lock().await;
            if state.tail.is_some() {
                let mismatch = state
                    .tail
                    .as_ref()
                    .is_some_and(|tail| tail.revision != conversation.content_revision);
                if !mismatch {
                    continue;
                }
                // A snapshot revision change means the projection may have
                // missed a deletion or retention gap. Empty the tail below the
                // next bounded fetch so merges cannot retain removed messages.
                state.tail = Some(Tail {
                    messages: Vec::new(),
                    revision: conversation.content_revision,
                    has_before: false,
                    fetched_at: Instant::now()
                        - self.inner.config.metadata_ttl
                        - std::time::Duration::from_millis(1),
                });
                continue;
            }
            let seeded = seeded_messages(snapshot, conversation);
            if !seeded.is_empty() {
                // The snapshot tail is a projection with an unknown truncation
                // point. Mark it stale so the first room traversal joins a
                // bounded history fetch instead of freezing a partial view.
                state.tail = Some(Tail {
                    messages: sorted(seeded),
                    revision: conversation.content_revision,
                    has_before: false,
                    fetched_at: Instant::now()
                        - self.inner.config.metadata_ttl
                        - std::time::Duration::from_millis(1),
                });
            }
        }
    }

    /// Drop every cached history tail and materialized message subtree after
    /// an upstream reconnect. A reconnect may have missed deletions, edits and
    /// retention gaps; the next read joins a fresh bounded history fetch.
    pub async fn reset_history_cache(&self) {
        self.inner.resync_generation.fetch_add(1, Ordering::AcqRel);
        let rooms: Vec<Arc<tokio::sync::Mutex<RoomState>>> = self
            .inner
            .rooms
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        for room in rooms {
            room.lock().await.tail = None;
        }
        if self.inner.api.is_user() {
            let mut tree = self.tree_write();
            let cached: Vec<_> = tree
                .room_roots()
                .flat_map(|(_, room)| {
                    ["messages", "attachments"]
                        .into_iter()
                        .filter_map(|name| tree.child(*room, name).map(|child| child.ino))
                })
                .collect();
            for ino in cached {
                tree.remove_subtree(ino);
            }
        }
    }

    /// Remove rooms that disappeared from the authorized snapshot so a
    /// reconnect never leaves stale mount entries behind.
    fn prune_rooms(&self, snapshot: &Snapshot) {
        let visible: std::collections::HashSet<&str> = snapshot
            .conversations
            .iter()
            .map(|conversation| conversation.id.as_str())
            .collect();
        let stale: Vec<(String, u64)> = {
            let tree = self.tree_snapshot();
            tree.room_roots()
                .filter(|(id, _)| !visible.contains(id.as_str()))
                .map(|(id, ino)| (id.clone(), *ino))
                .collect()
        };
        if stale.is_empty() {
            return;
        }
        let mut tree = self.tree_write();
        for (id, ino) in &stale {
            tree.remove_subtree(*ino);
            tree.remove_room_root(id);
        }
        drop(tree);
        let mut names = self
            .inner
            .room_names
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (id, _) in &stale {
            names.remove(id);
        }
    }

    pub fn conversation(&self, conversation_id: &str) -> Option<Conversation> {
        self.snapshot()?.conversation(conversation_id).cloned()
    }

    pub fn room_view(&self, conversation_id: &str) -> Option<crate::api::types::RoomView> {
        let snapshot = self.snapshot()?;
        snapshot.room(conversation_id).cloned().or_else(|| {
            snapshot
                .rooms
                .iter()
                .find(|room| room.name == conversation_id)
                .cloned()
        })
    }

    /// Infer the conversation containing a caller's working directory. This
    /// lets a launcher run from inside a room without an explicit `--in`.
    pub fn conversation_for_cwd(&self, cwd: Option<&Path>) -> Option<String> {
        let relative = cwd?.strip_prefix(self.mountpoint()).ok()?;
        let mut components = relative
            .components()
            .filter_map(|component| match component {
                std::path::Component::Normal(value) => value.to_str(),
                _ => None,
            });
        let first = components.next()?;
        let tree = self.tree_snapshot();
        let parent = if first == "direct" {
            let peer = components.next()?;
            tree.child(crate::fs::paths::DIRECT, peer)?.ino
        } else {
            tree.child(crate::fs::paths::ROOT, first)?.ino
        };
        let node = tree.node(parent)?;
        match &node.kind {
            crate::fs::tree::NodeKind::Room(conversation) => Some(conversation.clone()),
            _ => None,
        }
    }

    /// Resolve either a stable conversation id or a mounted room/direct name.
    pub fn resolve_conversation(&self, id_or_name: &str) -> Option<String> {
        if id_or_name.is_empty() {
            return None;
        }
        if let Some(path) = id_or_name.strip_prefix('/') {
            return self.conversation_for_cwd(Some(&self.mountpoint().join(path)));
        }
        if self.conversation(id_or_name).is_some() {
            return Some(id_or_name.to_owned());
        }
        {
            let tree = self.tree_snapshot();
            for parent in [crate::fs::paths::ROOT, crate::fs::paths::DIRECT] {
                for node in tree.children_of(parent) {
                    if node.name == id_or_name
                        && let crate::fs::tree::NodeKind::Room(conversation) = &node.kind
                    {
                        return Some(conversation.clone());
                    }
                }
            }
        }
        self.snapshot().and_then(|snapshot| {
            snapshot
                .rooms
                .iter()
                .find(|room| room.name == id_or_name)
                .map(|room| room.id.clone())
                .or_else(|| {
                    snapshot
                        .conversations
                        .iter()
                        .find(|conversation| {
                            conversation.view == id_or_name
                                || snapshot.conversation_name(&conversation.id) == id_or_name
                        })
                        .map(|conversation| conversation.id.clone())
                })
        })
    }

    pub fn conversation_name(&self, conversation_id: &str) -> String {
        if let Some(snapshot) = self.snapshot()
            && snapshot.conversation(conversation_id).is_some()
        {
            let name = snapshot.conversation_name(conversation_id);
            if !name.trim().is_empty() {
                return name;
            }
        }
        if let Some(room) = self.room_view(conversation_id)
            && !room.name.trim().is_empty()
        {
            return room.name;
        }
        conversation_id.to_owned()
    }

    pub fn room_state(&self, conversation_id: &str) -> Arc<tokio::sync::Mutex<RoomState>> {
        let mut rooms = self
            .inner
            .rooms
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(
            rooms
                .entry(conversation_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(RoomState::default()))),
        )
    }

    pub async fn ensure_tail(&self, conversation_id: &str) -> Result<TailSnapshot> {
        self.require_conversation_read(conversation_id)?;
        let slot = self.room_state(conversation_id);
        let mut state = slot.lock().await;
        let fresh = state
            .tail
            .as_ref()
            .is_some_and(|tail| tail.fetched_at.elapsed() < self.inner.config.metadata_ttl);
        if fresh {
            return Ok(tail_snapshot(state.tail.as_ref()));
        }
        state.loading = true;
        let result = self
            .inner
            .api
            .history(conversation_id, 100, None, None, None)
            .await;
        state.loading = false;
        let history = result?;
        self.require_conversation_read(conversation_id)?;
        let incoming_revision = history.content_revision.max(history.revision);
        let merged = match &state.tail {
            Some(tail) if incoming_revision == tail.revision => {
                merge_messages(&tail.messages, &history.messages)
            }
            _ => history.messages.clone(),
        };
        let revision = if incoming_revision == 0 {
            state.tail.as_ref().map_or(0, |tail| tail.revision)
        } else {
            incoming_revision
        };
        self.prune_message_entries(conversation_id, &history.messages, history.has_before);
        state.tail = Some(Tail {
            messages: merged,
            revision,
            has_before: history.has_before,
            fetched_at: Instant::now(),
        });
        Ok(tail_snapshot(state.tail.as_ref()))
    }

    pub async fn invalidate_tail(&self, conversation: &str) {
        let slot = self.room_state(conversation);
        if let Some(tail) = slot.lock().await.tail.as_mut() {
            tail.fetched_at = Instant::now() - self.config().metadata_ttl;
        }
    }

    pub async fn tail_revision(&self, conversation: &str) -> Option<u64> {
        let slot = self.room_state(conversation);
        let state = slot.lock().await;
        state.tail.as_ref().map(|tail| tail.revision)
    }

    pub async fn set_tail_revision(&self, conversation: &str, revision: u64) {
        if revision == 0 {
            return;
        }
        let slot = self.room_state(conversation);
        if let Some(tail) = slot.lock().await.tail.as_mut() {
            tail.revision = revision;
        }
    }

    pub fn unread_count(&self, conversation: &Conversation) -> Option<u64> {
        self.inner
            .unread_counts
            .lock()
            .ok()
            .and_then(|counts| counts.get(&conversation.id).copied())
            .or_else(|| conversation.unread.as_ref().map(|unread| unread.count))
    }

    pub async fn fetch_older(&self, conversation_id: &str) -> Result<bool> {
        self.require_conversation_read(conversation_id)?;
        let slot = self.room_state(conversation_id);
        let mut state = slot.lock().await;
        let Some(tail) = state.tail.as_ref() else {
            drop(state);
            self.ensure_tail(conversation_id).await?;
            return Ok(true);
        };
        if !tail.has_before {
            return Ok(false);
        }
        let before = tail.messages.first().map_or(0, |message| message.sequence);
        if before == 0 {
            return Ok(false);
        }
        let history = self
            .inner
            .api
            .history(conversation_id, 100, Some(before), None, None)
            .await?;
        let messages = merge_messages(
            state
                .tail
                .as_ref()
                .map(|tail| tail.messages.as_slice())
                .unwrap_or_default(),
            &history.messages,
        );
        let has_before = history.has_before;
        if let Some(tail) = state.tail.as_mut() {
            tail.messages = messages;
            tail.has_before = has_before;
            tail.fetched_at = Instant::now();
            if tail.revision == 0 {
                tail.revision = history.revision;
            }
        }
        Ok(true)
    }

    pub async fn message_by_id(&self, conversation_id: &str, id: &str) -> Result<Message> {
        self.require_conversation_read(conversation_id)?;
        // Transcript references are rendered as `<author>/<message-id>` so the
        // mount can be browsed without knowing a message id first. The server
        // API addresses messages by id alone.
        let id = id.rsplit('/').find(|part| !part.is_empty()).unwrap_or(id);
        if !self.inner.api.is_user()
            && let Some(message) = self.cached_message(conversation_id, id).await
        {
            return Ok(message);
        }
        let located = self
            .inner
            .api
            .history_by_message(conversation_id, id)
            .await?;
        if let Some(message) = located
            .messages
            .into_iter()
            .find(|message| message.id == id)
        {
            self.require_conversation_read(conversation_id)?;
            self.insert_message(conversation_id, message.clone()).await;
            return Ok(message);
        }
        Err(Error::not_found(format!("message `{id}` is not visible")))
    }

    async fn cached_message(&self, conversation_id: &str, id: &str) -> Option<Message> {
        let slot = self.room_state(conversation_id);
        let state = slot.lock().await;
        state.tail.as_ref().and_then(|tail| {
            tail.messages
                .iter()
                .find(|message| message.id == id)
                .cloned()
        })
    }

    pub async fn tail_messages(&self, conversation_id: &str) -> Vec<Message> {
        self.room_state(conversation_id)
            .lock()
            .await
            .tail
            .as_ref()
            .map_or_else(Vec::new, |tail| tail.messages.clone())
    }

    /// Re-read one message after a mutation. The local projection is updated
    /// immediately so reads do not have to wait for the WebSocket delta.
    pub async fn reload_message(&self, conversation_id: &str, message_id: &str) -> Result<()> {
        let located = self
            .inner
            .api
            .history_by_message(conversation_id, message_id)
            .await?;
        match located.messages.first() {
            Some(message) => {
                let message = message.clone();
                self.insert_message(conversation_id, message).await;
            }
            None => self.remove_message(conversation_id, message_id).await,
        }
        Ok(())
    }

    /// Remove a retracted message from both the cached tail and the mounted
    /// tree so `ls` and reads agree with the server immediately.
    pub async fn remove_message(&self, conversation_id: &str, message_id: &str) {
        {
            let slot = self.room_state(conversation_id);
            let mut state = slot.lock().await;
            if let Some(tail) = state.tail.as_mut() {
                tail.messages.retain(|message| message.id != message_id);
            }
        }
        let mut tree = self.tree_write();
        let Some(room) = tree.room_root(conversation_id) else {
            return;
        };
        let Some(messages) = tree.child(room, "messages") else {
            return;
        };
        let authors: Vec<u64> = tree
            .children_of(messages.ino)
            .into_iter()
            .map(|node| node.ino)
            .collect();
        for author in authors {
            if let Some(message) = tree.child(author, message_id) {
                let message_ino = message.ino;
                tree.remove_subtree(message_ino);
            }
        }
    }

    pub fn message_path(&self, conversation_id: &str, message: &Message) -> String {
        let tree = self.tree_snapshot();
        if let Some(room) = tree.room_root(conversation_id)
            && let Some(messages) = tree.child(room, "messages")
        {
            for author in tree.children_of(messages.ino) {
                let entry = tree.children_of(author.ino).into_iter().find(|entry| {
                    matches!(&entry.kind, crate::fs::tree::NodeKind::Message { message_id, .. } if message_id == &message.id)
                });
                if let Some(entry) = entry
                    && let Some(path) = tree.path_for(entry.ino)
                {
                    return path.trim_start_matches('/').to_owned();
                }
            }
        }
        let base = self
            .conversation_path(conversation_id)
            .unwrap_or_else(|| format!("/{conversation_id}"));
        format!(
            "{}/messages/{}/{}",
            base.trim_start_matches('/'),
            crate::naming::encode_component(message.author()),
            message.id
        )
    }

    pub fn conversation_path(&self, conversation_id: &str) -> Option<String> {
        let tree = self.tree_snapshot();
        let room = tree.room_root(conversation_id)?;
        tree.path_for(room)
    }

    pub async fn insert_message(&self, conversation_id: &str, message: Message) {
        let slot = self.room_state(conversation_id);
        let mut state = slot.lock().await;
        let tree_message = message.clone();
        let mut messages = state
            .tail
            .as_ref()
            .map(|tail| tail.messages.clone())
            .unwrap_or_default();
        messages.retain(|item| item.id != message.id);
        messages.push(message);
        let mut messages = sorted(messages);
        if messages.len() > MAX_TRANSCRIPT {
            let excess = messages.len() - MAX_TRANSCRIPT;
            messages.drain(..excess);
        }
        let (revision, has_before, fetched_at) = state.tail.as_ref().map_or_else(
            || (0, false, Instant::now() - self.config().metadata_ttl),
            |tail| (tail.revision, tail.has_before, tail.fetched_at),
        );
        state.tail = Some(Tail {
            messages,
            revision,
            has_before,
            fetched_at,
        });
        drop(state);
        self.index_message(conversation_id, &tree_message);
    }

    pub fn publish_event(&self, line: String) {
        self.inner.events.publish(line);
    }

    pub fn publish_upstream(&self, line: String) {
        self.inner.events.publish_upstream(line);
    }

    pub fn media_cache_get(&self, media_id: &str) -> Option<MediaInfo> {
        self.inner
            .media_meta
            .lock()
            .ok()
            .and_then(|cache| cache.get(media_id).cloned())
    }

    pub fn media_cache_put(&self, info: MediaInfo) {
        if let Ok(mut cache) = self.inner.media_meta.lock() {
            if cache.len() >= 4096 && !cache.contains_key(&info.media_id) {
                cache.clear();
            }
            cache.insert(info.media_id.clone(), info);
        }
    }

    pub async fn media_info(&self, media_id: &str) -> Result<MediaInfo> {
        if let Some(info) = self.media_cache_get(media_id)
            && !info.expired
            && info.expires.is_none_or(|expires| expires > unix_seconds())
        {
            return Ok(info);
        }
        self.refresh_media_info(media_id).await
    }

    /// Re-query media metadata without trusting a cached grant. Opening and
    /// each streamed read use this so a revoked attachment fails promptly.
    pub async fn refresh_media_info(&self, media_id: &str) -> Result<MediaInfo> {
        let info = self.inner.api.media_info(media_id).await?;
        self.media_cache_put(info.clone());
        Ok(info)
    }

    pub async fn download_state(
        &self,
        info: &MediaInfo,
    ) -> Result<Arc<tokio::sync::Mutex<DownloadState>>> {
        let existing = {
            let downloads = self
                .inner
                .downloads
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            downloads.get(&info.media_id).cloned()
        };
        if let Some(state) = existing {
            let mut guard = state.lock().await;
            if guard.info.size != info.size {
                // The attachment changed since it was cached. Drop the byte
                // prefix rather than serving bytes from an older revision.
                let _ = std::fs::remove_file(&guard.path);
                guard.info = info.clone();
            }
            drop(guard);
            return Ok(state);
        }
        let dir = &self.inner.download_dir;
        tokio::fs::create_dir_all(dir).await.map_err(|error| {
            Error::unavailable(format!("cannot create download cache: {error}"))
        })?;
        let path = dir.join(download_filename(&info.media_id));
        let state = Arc::new(tokio::sync::Mutex::new(DownloadState {
            info: info.clone(),
            path,
        }));
        let mut downloads = self
            .inner
            .downloads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if downloads.len() >= 4096 {
            downloads.retain(|_, slot| Arc::strong_count(slot) > 1);
        }
        Ok(Arc::clone(
            downloads.entry(info.media_id.clone()).or_insert(state),
        ))
    }

    /// Evict idle cached files after a download grows the cache.
    pub(crate) fn evict_download_cache(&self, keep: &Path) {
        let capacity = u64::try_from(self.config().cache_capacity).unwrap_or(u64::MAX);
        let Ok(entries) = std::fs::read_dir(&self.inner.download_dir) else {
            return;
        };
        let mut downloads = self
            .inner
            .downloads
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let slots: HashMap<_, _> = downloads
            .iter()
            .map(|(id, slot)| (download_filename(id), (id.clone(), Arc::clone(slot))))
            .collect();
        let mut files: Vec<(std::time::SystemTime, u64, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let metadata = entry.metadata().ok()?;
                if !metadata.is_file() || path.extension().is_none_or(|ext| ext != "bin") {
                    return None;
                }
                Some((
                    metadata.modified().unwrap_or(std::time::UNIX_EPOCH),
                    metadata.len(),
                    path,
                ))
            })
            .collect();
        let mut total: u64 = files.iter().map(|(_, size, _)| *size).sum();
        if total <= capacity {
            return;
        }
        files.sort_by_key(|(modified, _, _)| *modified);
        for (_, size, path) in files {
            if total <= capacity {
                break;
            }
            if path == keep {
                continue;
            }
            let matched = path.file_name().and_then(|name| slots.get(name));
            let _slot = match matched {
                Some((_, slot)) => match slot.try_lock() {
                    Ok(guard) => Some(guard),
                    Err(_) => continue,
                },
                None => None,
            };
            if std::fs::remove_file(&path).is_ok() {
                total = total.saturating_sub(size);
                drop(_slot);
                if let Some((media_id, slot)) = matched
                    && Arc::strong_count(slot) <= 2
                {
                    downloads.remove(media_id);
                }
            }
        }
    }

    pub fn setting_lock(&self, key: String) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .inner
            .write_locks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if locks.len() >= 1024 && !locks.contains_key(&key) {
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        Arc::clone(locks.entry(key).or_default())
    }

    pub fn next_handle(&self) -> u64 {
        self.inner.next_fh.fetch_add(1, Ordering::Relaxed)
    }

    pub fn resync_generation(&self) -> u64 {
        self.inner.resync_generation.load(Ordering::Acquire)
    }

    pub fn store_handle(&self, handle: OpenHandle) -> u64 {
        let fh = self.next_handle();
        if let Ok(mut opens) = self.inner.opens.lock() {
            opens.insert(fh, handle);
        }
        fh
    }

    pub fn handle_kind(&self, fh: u64, ino: u64) -> Option<OpenKind> {
        self.inner.opens.lock().ok().and_then(|opens| {
            opens.get(&fh).and_then(|handle| {
                if handle.ino != ino
                    || (self.inner.api.is_user() && handle.generation != self.resync_generation())
                {
                    return None;
                }
                Some(match &handle.kind {
                    OpenKind::Body(body) => OpenKind::Body(Arc::clone(body)),
                    OpenKind::Static { data } => OpenKind::Static { data: data.clone() },
                    OpenKind::Attachment { info } => OpenKind::Attachment { info: info.clone() },
                    OpenKind::Setting {
                        scope,
                        kind,
                        buffer,
                        dirty,
                        valid,
                        uncertain,
                    } => OpenKind::Setting {
                        scope: scope.clone(),
                        kind: *kind,
                        buffer: buffer.clone(),
                        dirty: *dirty,
                        valid: *valid,
                        uncertain: *uncertain,
                    },
                })
            })
        })
    }

    pub fn handle_has_writes(&self, fh: u64, ino: u64) -> bool {
        self.inner.opens.lock().is_ok_and(|opens| {
            opens.get(&fh).is_some_and(|handle| {
                handle.ino == ino
                    && matches!(
                        handle.kind,
                        OpenKind::Body(_)
                            | OpenKind::Setting { dirty: true, .. }
                            | OpenKind::Setting {
                                uncertain: true,
                                ..
                            }
                    )
            })
        })
    }

    pub fn handle_conversation(&self, fh: u64, ino: u64) -> Option<String> {
        let opens = self.inner.opens.lock().ok()?;
        let handle = opens.get(&fh).filter(|handle| handle.ino == ino)?;
        handle.conversation.clone()
    }

    pub fn take_handle(&self, fh: u64) -> Option<OpenHandle> {
        self.inner
            .opens
            .lock()
            .ok()
            .and_then(|mut opens| opens.remove(&fh))
    }

    pub fn update_setting_handle(&self, fh: u64, buffer: Vec<u8>, dirty: bool, valid: bool) {
        if let Ok(mut opens) = self.inner.opens.lock()
            && let Some(handle) = opens.get_mut(&fh)
            && let OpenKind::Setting {
                buffer: current,
                dirty: current_dirty,
                valid: current_valid,
                ..
            } = &mut handle.kind
        {
            *current = buffer;
            *current_dirty = dirty;
            *current_valid = valid;
        }
    }

    pub fn mark_setting_uncertain(&self, fh: u64) {
        if let Ok(mut opens) = self.inner.opens.lock()
            && let Some(handle) = opens.get_mut(&fh)
            && let OpenKind::Setting { uncertain, .. } = &mut handle.kind
        {
            *uncertain = true;
        }
    }

    pub fn connected(&self) -> bool {
        self.inner.connected.load(Ordering::Relaxed)
    }

    pub fn set_connected(&self, value: bool) {
        self.inner.connected.store(value, Ordering::Relaxed);
    }

    /// Mark conversations whose next full frame must establish a baseline.
    pub fn begin_event_session(&self, conversations: impl IntoIterator<Item = String>) {
        let pending = conversations.into_iter().collect();
        if let Ok(mut baseline) = self.inner.event_baseline.lock() {
            *baseline = Some(pending);
        }
    }

    /// True once for a baseline conversation's first frame in this session.
    pub fn claim_event_baseline(&self, conversation: &str) -> bool {
        self.inner
            .event_baseline
            .lock()
            .ok()
            .and_then(|mut baseline| {
                baseline
                    .as_mut()
                    .map(|pending| pending.remove(conversation))
            })
            .unwrap_or(false)
    }

    /// Treat a conversation discovered after the WebSocket session started as
    /// a baseline too: its first full frame describes the room that just
    /// appeared, not a burst of messages the watcher should replay.
    pub fn mark_event_baseline(&self, conversation: &str) {
        if let Ok(mut baseline) = self.inner.event_baseline.lock()
            && let Some(pending) = baseline.as_mut()
        {
            pending.insert(conversation.to_owned());
        }
    }

    /// Record an observed unread count and return the previous value. `None`
    /// means this conversation has not been observed in the current session.
    pub fn observe_unread(&self, conversation: &str, count: u64) -> Option<u64> {
        self.inner
            .unread_counts
            .lock()
            .ok()
            .and_then(|mut counts| counts.insert(conversation.to_owned(), count))
    }

    pub fn command_refresh(&self, ino: u64) -> Option<(Arc<Snapshot>, CommandRefresh)> {
        let current = self.inner.snapshot.read().ok()?;
        let snapshot = Arc::clone(current.as_ref()?);
        let mut refresh = self.inner.command_refresh.lock().ok()?;
        let deadline = refresh
            .entry(ino)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(Instant::now())));
        Some((snapshot, Arc::clone(deadline)))
    }

    pub fn pending(&self) -> Vec<(String, Pending)> {
        let mut values: Vec<_> = self
            .inner
            .pending
            .lock()
            .map(|pending| {
                pending
                    .iter()
                    .map(|(key, value)| {
                        (
                            key.clone(),
                            Pending {
                                key: value.key.clone(),
                                description: value.description.clone(),
                                since: value.since,
                                deadline: value.deadline,
                                operation: value.operation.clone(),
                            },
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        values.sort_by(|left, right| left.0.cmp(&right.0));
        values
    }

    pub fn pending_entries(&self) -> Vec<Pending> {
        let mut entries: Vec<_> = self
            .inner
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .cloned()
            .collect();
        entries.sort_by(|left, right| {
            left.since
                .cmp(&right.since)
                .then_with(|| left.key.cmp(&right.key))
        });
        entries
    }

    pub fn add_pending(&self, pending: Pending) -> Result<()> {
        if self.config().read_only {
            return Err(Error::ReadOnly);
        }
        let mut map = self
            .inner
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let key = pending.key.clone();
        map.insert(key.clone(), pending);
        if let Err(error) = persist_pending(&self.inner.state_dir, &map) {
            map.remove(&key);
            return Err(Error::unavailable(format!(
                "cannot record pending operation: {error}"
            )));
        }
        Ok(())
    }

    pub fn remove_pending(&self, key: &str) {
        let mut map = self
            .inner
            .pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pending) = map.remove(key)
            && let Err(error) = persist_pending(&self.inner.state_dir, &map)
        {
            map.insert(key.to_owned(), pending);
            tracing::warn!(%error, %key, "could not clear the pending operation");
        }
    }

    pub fn now(&self) -> u64 {
        unix_seconds()
    }

    pub fn tree_snapshot(&self) -> std::sync::RwLockReadGuard<'_, Tree> {
        self.inner
            .tree
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn tree_write(&self) -> std::sync::RwLockWriteGuard<'_, Tree> {
        self.inner
            .tree
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn operations(&self) -> BTreeMap<String, bool> {
        self.snapshot()
            .map(|snapshot| snapshot.credential_operations())
            .unwrap_or_default()
    }

    pub fn has_operation(&self, name: &str) -> bool {
        if self.inner.api.is_user() {
            return matches!(
                name,
                "read"
                    | "send"
                    | "react"
                    | "commands"
                    | "media_upload"
                    | "library"
                    | "profile"
                    | "read_ack"
            );
        }
        self.operations().get(name).copied().unwrap_or(false)
    }

    pub fn online(&self) -> BTreeSet<String> {
        let mut online = self
            .inner
            .presence
            .read()
            .map(|set| set.clone())
            .unwrap_or_default();
        if self.connected()
            && let Some(snapshot) = self.snapshot()
        {
            online.insert(snapshot.username().to_owned());
        }
        online
    }

    pub fn set_presence(&self, online: Vec<String>) {
        if let Ok(mut presence) = self.inner.presence.write() {
            presence.clear();
            presence.extend(online);
        }
    }

    pub fn node_count(&self) -> usize {
        self.tree_snapshot().len()
    }
}

#[derive(Clone, Default)]
pub struct TailSnapshot {
    pub messages: Vec<Message>,
    pub revision: u64,
    pub has_before: bool,
}

fn tail_snapshot(tail: Option<&Tail>) -> TailSnapshot {
    tail.map_or_else(TailSnapshot::default, |tail| TailSnapshot {
        messages: tail.messages.clone(),
        revision: tail.revision,
        has_before: tail.has_before,
    })
}

fn download_filename(media_id: &str) -> std::ffi::OsString {
    format!("{}.bin", crate::naming::encode_component(media_id)).into()
}

fn load_pending(state_dir: &Path) -> Result<HashMap<String, Pending>> {
    let path = state_dir.join("pending.json");
    let contents = match std::fs::read(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(error) => return Err(Error::Io(error)),
    };
    let items = serde_json::from_slice::<Vec<Pending>>(&contents).map_err(|error| {
        Error::invalid(format!(
            "invalid pending state at {}: {error}",
            path.display()
        ))
    })?;
    Ok(items
        .into_iter()
        .map(|pending| (pending.key.clone(), pending))
        .collect())
}

fn persist_pending(state_dir: &Path, pending: &HashMap<String, Pending>) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;

    let mut items: Vec<_> = pending.values().collect();
    items.sort_by(|left, right| {
        left.since
            .cmp(&right.since)
            .then_with(|| left.key.cmp(&right.key))
    });
    let temporary = state_dir.join(format!(".pending-{}", uuid::Uuid::new_v4()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    let result = (|| {
        serde_json::to_writer(&mut file, &items)?;
        file.flush()?;
        file.sync_all()?;
        std::fs::rename(&temporary, state_dir.join("pending.json"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temporary);
    }
    result
}

fn seeded_messages(snapshot: &Snapshot, conversation: &Conversation) -> Vec<Message> {
    if conversation.is_direct() {
        return snapshot
            .direct
            .iter()
            .filter(|message| message.private_id.as_deref() == Some(conversation.id.as_str()))
            .cloned()
            .collect();
    }
    snapshot
        .room(&conversation.id)
        .map(|room| room.messages.clone())
        .unwrap_or_default()
}

fn sorted(mut messages: Vec<Message>) -> Vec<Message> {
    messages.sort_by(|left, right| {
        left.sequence
            .cmp(&right.sequence)
            .then_with(|| left.id.cmp(&right.id))
    });
    messages.dedup_by(|left, right| left.id == right.id);
    messages
}

fn merge_messages(existing: &[Message], incoming: &[Message]) -> Vec<Message> {
    let mut messages = existing.to_vec();
    for message in incoming {
        if !messages.iter().any(|item| item.id == message.id) {
            messages.push(message.clone());
        }
    }
    let mut messages = sorted(messages);
    if messages.len() > MAX_TRANSCRIPT {
        let excess = messages.len() - MAX_TRANSCRIPT;
        messages.drain(..excess);
    }
    messages
}

pub fn runtime_directory(mountpoint: &Path, uid: u32) -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let base = std::path::absolute(&base).unwrap_or(base);
    let key = crate::fs::paths::fnv1a(mountpoint.to_string_lossy().as_bytes());
    base.join(format!("chatfs-{uid}-{key:016x}"))
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn pending_send_markdown_defaults_true_for_older_journals() {
        let operation: PendingOperation =
            serde_json::from_str(r#"{"kind":"send","conversation":"/lobby","text":"old"}"#)
                .expect("old send");
        assert!(matches!(
            operation,
            PendingOperation::Send { markdown: true, .. }
        ));
        let operation: PendingOperation = serde_json::from_str(
            r#"{"kind":"send","conversation":"/lobby","text":"plain","markdown":false}"#,
        )
        .expect("plain send");
        assert!(matches!(
            operation,
            PendingOperation::Send {
                markdown: false,
                ..
            }
        ));
    }

    #[test]
    fn only_replays_keyed_operations_inside_the_receipt_window() {
        let mut pending = Pending {
            key: "key".to_owned(),
            description: "edit message".to_owned(),
            since: 500,
            deadline: 502,
            operation: PendingOperation::Command {
                conversation: Some("room".to_owned()),
                command: "/edit id text".to_owned(),
            },
        };
        assert!(!pending.replayable_at(499));
        assert!(pending.replayable_at(500 + 23 * 60 * 60 - 1));
        assert!(!pending.replayable_at(500 + 23 * 60 * 60));
        pending.operation = PendingOperation::Unknown;
        assert!(!pending.replayable_at(501));
    }

    #[test]
    fn journals_are_private_and_malformed_records_are_reported() {
        use std::os::unix::fs::PermissionsExt as _;
        let directory = tempfile::tempdir().expect("state directory");
        persist_pending(directory.path(), &HashMap::new()).expect("persist");
        let path = directory.path().join("pending.json");
        assert_eq!(
            path.metadata()
                .expect("journal metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert!(
            load_pending(directory.path())
                .expect("load journal")
                .is_empty()
        );
        std::fs::write(path, "not json").expect("corrupt fixture");
        assert!(load_pending(directory.path()).is_err());
    }
}
