use std::collections::HashMap;
use std::ffi::OsStr;

use fuser::FileType;

use super::paths;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccountFile {
    Profile,
    Presence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomFile {
    Info,
    Members,
    Recent,
    Mentions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageFile {
    Body,
    Info,
    Reactions,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingKind {
    Color,
    DisplayName,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingFile {
    Options,
    Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Global,
    Room(String),
}

/// Commands that ChatFS implements locally so their output can include
/// mount-specific identity. They are only exposed when the server's command
/// catalogue reports the corresponding command for some visible context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchKind {
    Chatctl,
    Read,
    Send,
    Reply,
    Upload,
    React,
    Edit,
    Delete,
    Native(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeKind {
    Root,
    Readme,
    EventsLink,
    Accounts,
    OnlineAccounts,
    Account(String),
    AccountFile {
        account: String,
        file: AccountFile,
    },
    Direct,
    Settings,
    RoomSettings(String),
    SettingGroup {
        scope: Scope,
        kind: SettingKind,
    },
    Setting {
        scope: Scope,
        kind: SettingKind,
        file: SettingFile,
    },
    Server,
    Commands(Option<String>),
    Status,
    MediaQuota,
    Launcher {
        kind: LaunchKind,
        conversation: Option<String>,
        message_id: Option<String>,
    },
    Room(String),
    RoomFile {
        conversation: String,
        file: RoomFile,
    },
    Attachments(String),
    Attachment {
        conversation: String,
        media_id: String,
        filename: String,
    },
    Messages(String),
    Author {
        conversation: String,
        author: String,
        author_id: String,
    },
    AuthorLink {
        account: String,
        target: String,
    },
    Message {
        conversation: String,
        author: String,
        message_id: String,
    },
    MessageFile {
        conversation: String,
        message_id: String,
        file: MessageFile,
        author_id: String,
        author: String,
    },
    MessageAttachments {
        conversation: String,
        message_id: String,
    },
    MessageAttachment {
        conversation: String,
        message_id: String,
        media_id: String,
        filename: String,
    },
    MessageAttachmentLink {
        conversation: String,
        message_id: String,
        media_id: String,
        target: String,
    },
}

impl NodeKind {
    pub fn conversation_id(&self) -> Option<&str> {
        match self {
            Self::Room(id)
            | Self::RoomSettings(id)
            | Self::Attachments(id)
            | Self::Messages(id) => Some(id),
            Self::RoomFile { conversation, .. }
            | Self::Author { conversation, .. }
            | Self::Message { conversation, .. }
            | Self::MessageFile { conversation, .. }
            | Self::Attachment { conversation, .. }
            | Self::MessageAttachments { conversation, .. }
            | Self::MessageAttachment { conversation, .. }
            | Self::MessageAttachmentLink { conversation, .. } => Some(conversation),
            Self::SettingGroup {
                scope: Scope::Room(id),
                ..
            }
            | Self::Setting {
                scope: Scope::Room(id),
                ..
            } => Some(id),
            Self::Commands(conversation) | Self::Launcher { conversation, .. } => {
                conversation.as_deref()
            }
            _ => None,
        }
    }

    pub fn file_type(&self) -> FileType {
        match self {
            Self::Root
            | Self::Accounts
            | Self::Account(_)
            | Self::Direct
            | Self::RoomSettings(_)
            | Self::Settings
            | Self::SettingGroup { .. }
            | Self::Server
            | Self::Commands(_)
            | Self::Room(_)
            | Self::Attachments(_)
            | Self::Messages(_)
            | Self::Author { .. }
            | Self::Message { .. }
            | Self::MessageAttachments { .. } => FileType::Directory,
            Self::EventsLink | Self::AuthorLink { .. } | Self::MessageAttachmentLink { .. } => {
                FileType::Symlink
            }
            _ => FileType::RegularFile,
        }
    }

    pub fn is_dir(&self) -> bool {
        self.file_type() == FileType::Directory
    }

    pub fn is_symlink(&self) -> bool {
        self.file_type() == FileType::Symlink
    }
}

#[derive(Debug, Clone)]
pub struct Node {
    pub ino: u64,
    pub parent: u64,
    pub name: String,
    pub kind: NodeKind,
    /// Lower values list first. Message entries carry the negated server
    /// sequence so appending a newer message still surfaces it first.
    pub sort_key: i64,
}

#[derive(Debug)]
pub struct Tree {
    nodes: HashMap<u64, Node>,
    children: HashMap<u64, HashMap<String, u64>>,
    next: u64,
    room_roots: HashMap<String, u64>,
}

impl Tree {
    pub fn new() -> Self {
        let mut tree = Self {
            nodes: HashMap::new(),
            children: HashMap::new(),
            next: paths::FIRST_DYNAMIC,
            room_roots: HashMap::new(),
        };
        let root = Node {
            ino: paths::ROOT,
            parent: paths::ROOT,
            name: String::new(),
            kind: NodeKind::Root,
            sort_key: 0,
        };
        tree.nodes.insert(paths::ROOT, root);
        tree.insert_fixed(paths::README, paths::ROOT, "README.md", NodeKind::Readme);
        tree.insert_fixed(
            paths::CHATCTL,
            paths::ROOT,
            "chatctl",
            NodeKind::Launcher {
                kind: LaunchKind::Chatctl,
                conversation: None,
                message_id: None,
            },
        );
        tree.insert_fixed(
            paths::EVENTS_LINK,
            paths::ROOT,
            "events.sock",
            NodeKind::EventsLink,
        );
        tree.insert_fixed(paths::ACCOUNTS, paths::ROOT, "accounts", NodeKind::Accounts);
        tree.insert_fixed(
            paths::ONLINE,
            paths::ACCOUNTS,
            "online",
            NodeKind::OnlineAccounts,
        );
        tree.insert_fixed(paths::DIRECT, paths::ROOT, "direct", NodeKind::Direct);
        tree.insert_fixed(paths::SETTINGS, paths::ROOT, "settings", NodeKind::Settings);
        tree.insert_fixed(paths::SERVER, paths::ROOT, "server", NodeKind::Server);
        tree.insert_fixed(paths::STATUS, paths::SERVER, "status", NodeKind::Status);
        tree.insert_fixed(paths::MEDIA, paths::SERVER, "media", NodeKind::MediaQuota);
        tree.insert_fixed(
            paths::COMMANDS,
            paths::SERVER,
            "commands",
            NodeKind::Commands(None),
        );
        tree
    }

    fn insert_node(&mut self, node: Node) {
        if node.ino != node.parent {
            self.children
                .entry(node.parent)
                .or_default()
                .insert(node.name.clone(), node.ino);
        }
        self.nodes.insert(node.ino, node);
    }

    fn insert_fixed(&mut self, ino: u64, parent: u64, name: &str, kind: NodeKind) {
        self.insert_node(Node {
            ino,
            parent,
            name: name.to_owned(),
            kind,
            sort_key: 0,
        });
    }

    pub fn node(&self, ino: u64) -> Option<&Node> {
        self.nodes.get(&ino)
    }

    pub fn alloc(&mut self, parent: u64, name: String, kind: NodeKind) -> u64 {
        let ino = self.next;
        self.next = self.next.saturating_add(1);
        self.insert_node(Node {
            ino,
            parent,
            name,
            kind,
            sort_key: 0,
        });
        ino
    }

    pub fn child(&self, parent: u64, name: &str) -> Option<&Node> {
        let ino = self.children.get(&parent)?.get(name)?;
        self.nodes.get(ino)
    }

    pub fn children_of(&self, parent: u64) -> Vec<&Node> {
        let Some(entries) = self.children.get(&parent) else {
            return Vec::new();
        };
        let mut children: Vec<&Node> = entries
            .values()
            .filter_map(|ino| self.nodes.get(ino))
            .collect();
        children.sort_by(|left, right| left.name.cmp(&right.name));
        children
    }

    /// Children in allocation order. Directory listings use this so entries
    /// appended newest-first stay newest-first instead of being name-sorted.
    pub fn children_in_order(&self, parent: u64) -> Vec<&Node> {
        let Some(entries) = self.children.get(&parent) else {
            return Vec::new();
        };
        let mut children: Vec<&Node> = entries
            .values()
            .filter_map(|ino| self.nodes.get(ino))
            .collect();
        children.sort_by(|left, right| {
            left.sort_key
                .cmp(&right.sort_key)
                .then_with(|| left.ino.cmp(&right.ino))
        });
        children
    }

    pub fn set_sort_key(&mut self, ino: u64, key: i64) {
        if let Some(node) = self.nodes.get_mut(&ino) {
            node.sort_key = key;
        }
    }

    pub fn remove_subtree(&mut self, ino: u64) {
        if let Some(node) = self.nodes.get(&ino)
            && node.ino != node.parent
            && let Some(siblings) = self.children.get_mut(&node.parent)
        {
            siblings.remove(&node.name);
            if siblings.is_empty() {
                self.children.remove(&node.parent);
            }
        }
        let mut doomed = vec![ino];
        let mut index = 0usize;
        while index < doomed.len() {
            let parent = doomed[index];
            index += 1;
            if let Some(entries) = self.children.remove(&parent) {
                doomed.extend(entries.into_values());
            }
        }
        for ino in doomed {
            if let Some(node) = self.nodes.remove(&ino)
                && let NodeKind::Room(_) = node.kind
            {
                self.room_roots.retain(|_, root| *root != ino);
            }
        }
    }

    pub fn ensure_child(&mut self, parent: u64, name: &str, kind: NodeKind) -> u64 {
        if let Some(node) = self.child(parent, name) {
            return node.ino;
        }
        self.alloc(parent, name.to_owned(), kind)
    }

    pub fn room_root(&self, conversation: &str) -> Option<u64> {
        self.room_roots.get(conversation).copied()
    }

    pub fn set_room_root(&mut self, conversation: &str, ino: u64) {
        self.room_roots.insert(conversation.to_owned(), ino);
    }

    pub fn room_roots(&self) -> impl Iterator<Item = (&String, &u64)> {
        self.room_roots.iter()
    }

    pub fn remove_room_root(&mut self, conversation: &str) {
        self.room_roots.remove(conversation);
    }

    pub fn contains_name(&self, parent: u64, name: &str) -> bool {
        self.child(parent, name).is_some()
    }

    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    pub fn remove_children(&mut self, parent: u64) {
        let doomed: Vec<u64> = self
            .children
            .get(&parent)
            .map(|entries| entries.values().copied().collect())
            .unwrap_or_default();
        for ino in doomed {
            self.remove_subtree(ino);
        }
    }

    pub fn path_for(&self, ino: u64) -> Option<String> {
        let mut parts = Vec::new();
        let mut current = self.node(ino)?;
        while current.ino != paths::ROOT {
            parts.push(current.name.clone());
            current = self.node(current.parent)?;
        }
        parts.reverse();
        Some(format!("/{}", parts.join("/")))
    }

    pub fn name_os(&self, ino: u64) -> Option<&OsStr> {
        self.node(ino).map(|node| OsStr::new(&node.name))
    }

    pub fn resolve_relative(&self, parent: u64, name: &OsStr) -> Option<u64> {
        let name = name.to_str()?;
        if name == "." {
            return Some(parent);
        }
        if name == ".." {
            return self.node(parent).map(|node| node.parent);
        }
        self.child(parent, name).map(|node| node.ino)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_is_its_parent_but_never_a_child() {
        let tree = Tree::new();
        assert_eq!(
            tree.node(paths::ROOT).map(|node| node.parent),
            Some(paths::ROOT)
        );
        assert!(tree.child(paths::ROOT, "").is_none());
        assert!(tree.child(paths::ROOT, "README.md").is_some());
        assert!(
            tree.children_of(paths::ROOT)
                .iter()
                .all(|node| node.ino != paths::ROOT)
        );
        assert!(
            tree.children_in_order(paths::ROOT)
                .iter()
                .all(|node| !node.name.is_empty())
        );
    }

    #[test]
    fn server_media_is_a_regular_file() {
        let tree = Tree::new();
        let node = tree.node(paths::MEDIA);
        assert_eq!(
            tree.path_for(paths::MEDIA).as_deref(),
            Some("/server/media")
        );
        assert_eq!(
            node.map(|node| node.kind.file_type()),
            Some(FileType::RegularFile)
        );
        assert_eq!(node.map(|node| node.parent), Some(paths::SERVER));
    }

    #[test]
    fn child_index_tracks_alloc_and_subtree_removal() {
        let mut tree = Tree::new();
        let room = tree.alloc(
            paths::ROOT,
            "lobby".to_owned(),
            NodeKind::Room("room-1".to_owned()),
        );
        tree.set_room_root("room-1", room);
        let messages = tree.alloc(
            room,
            "messages".to_owned(),
            NodeKind::Messages("room-1".to_owned()),
        );
        let body = tree.alloc(
            messages,
            "body".to_owned(),
            NodeKind::RoomFile {
                conversation: "room-1".to_owned(),
                file: RoomFile::Info,
            },
        );
        assert_eq!(tree.child(paths::ROOT, "lobby").map(|n| n.ino), Some(room));
        assert_eq!(tree.child(room, "messages").map(|n| n.ino), Some(messages));
        assert_eq!(tree.child(messages, "body").map(|n| n.ino), Some(body));
        tree.remove_subtree(room);
        assert!(tree.child(paths::ROOT, "lobby").is_none());
        assert!(tree.node(room).is_none());
        assert!(tree.node(messages).is_none());
        assert!(tree.node(body).is_none());
        assert!(tree.room_root("room-1").is_none());
    }
}
