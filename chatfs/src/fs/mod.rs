//! The FUSE filesystem implementation.
//!
//! Every callback is intentionally synchronous at the `fuser` boundary. The
//! filesystem is a view over an async HTTP client, so callbacks bridge into the
//! Tokio runtime with [`ChatFs::block_on`]. FUSE dispatches these callbacks on
//! its own worker threads, never on a Tokio worker, which keeps that bridge
//! sound.

mod body;
mod content;
mod materialize;
pub(crate) mod paths;
mod settings;
pub(crate) mod state;
mod stream;
mod tree;

use std::time::{Duration, SystemTime};

use fuser::{
    AccessFlags, Errno, FileAttr, FileHandle, FileType, Filesystem, Generation, INodeNo, LockOwner,
    OpenFlags, ReplyAttr, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry, ReplyOpen, ReplyWrite,
    Request, WriteFlags,
};

use crate::error::Result;
use crate::fs::state::OpenKind;
use crate::fs::tree::{MessageFile, Node, NodeKind, SettingFile};
pub use state::ChatFs;

const TTL: Duration = Duration::from_secs(1);

fn attr_ttl(node: &Node) -> Duration {
    if cfg!(target_os = "macos")
        && matches!(
            node.kind,
            NodeKind::MediaQuota
                | NodeKind::RoomFile {
                    file: tree::RoomFile::Recent | tree::RoomFile::Mentions,
                    ..
                }
        )
    {
        Duration::ZERO
    } else {
        TTL
    }
}

impl Filesystem for ChatFs {
    fn init(&mut self, _req: &Request, config: &mut fuser::KernelConfig) -> std::io::Result<()> {
        // Keep truncation on the same handle as the replacement write.
        let _ = config.add_capabilities(fuser::InitFlags::FUSE_ATOMIC_O_TRUNC);
        Ok(())
    }

    fn lookup(&self, _req: &Request, parent: INodeNo, name: &std::ffi::OsStr, reply: ReplyEntry) {
        let Some(parent_node) = self.node(parent.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if !parent_node.kind.is_dir() {
            reply.error(Errno::ENOTDIR);
            return;
        }
        let Some(name) = name.to_str() else {
            reply.error(Errno::ENOENT);
            return;
        };
        let result = self.block_on(self.ensure_children(parent.0, &parent_node));
        if let Err(error) = result {
            reply.error(error.errno());
            return;
        }
        let mut node = {
            let tree = self.tree_snapshot();
            tree.child(parent.0, name).cloned()
        };
        if node.is_none() {
            let fallback = match &parent_node.kind {
                NodeKind::Messages(conversation) => Some((conversation.clone(), None)),
                NodeKind::Author { conversation, .. } => Some((
                    conversation.clone(),
                    Some(crate::fs::paths::decode_name(name).unwrap_or_else(|| name.to_owned())),
                )),
                _ => None,
            };
            if let Some((conversation, message_id)) = fallback {
                let result = match message_id {
                    Some(message_id) => self.block_on(self.ensure_message_child(
                        parent.0,
                        &conversation,
                        &message_id,
                    )),
                    None => self
                        .block_on(self.extend_messages(parent.0, &conversation, name))
                        .map(|_| ()),
                };
                if let Err(error) = result {
                    reply.error(error.errno());
                    return;
                }
                node = {
                    let tree = self.tree_snapshot();
                    tree.child(parent.0, name).cloned()
                };
            }
        }
        match node {
            Some(node) => reply.entry(&attr_ttl(&node), &self.attr(&node), Generation(0)),
            None => reply.error(Errno::ENOENT),
        }
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let mut attr = self.attr(&node);
        if let Some(fh) = fh {
            match self.handle_kind(fh.0, ino.0) {
                Some(OpenKind::Body(body)) => {
                    attr.size = self.block_on(async { body.lock().await.buffer.len() as u64 })
                }
                Some(OpenKind::Setting { buffer, .. }) => attr.size = buffer.len() as u64,
                Some(OpenKind::Attachment { info }) => attr.size = info.size,
                Some(OpenKind::Static { data }) => attr.size = data.len() as u64,
                None => {}
            }
        }
        reply.attr(&attr_ttl(&node), &attr);
    }

    #[allow(clippy::too_many_arguments)]
    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        uid: Option<u32>,
        gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<fuser::TimeOrNow>,
        _mtime: Option<fuser::TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<fuser::BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if matches!(
            node.kind,
            NodeKind::MessageFile {
                file: MessageFile::Body,
                ..
            }
        ) {
            if mode.is_some() || uid.is_some() || gid.is_some() {
                reply.error(Errno::EPERM);
                return;
            }
            let mut attr = self.attr(&node);
            if let Some(size) = size {
                match self.block_on(self.truncate_body(&node, fh.map(|handle| handle.0), size)) {
                    Ok(size) => attr.size = size,
                    Err(error) => {
                        reply.error(error.errno());
                        return;
                    }
                }
            }
            reply.attr(&TTL, &attr);
            return;
        }
        let is_setting = matches!(
            node.kind,
            NodeKind::Setting {
                file: SettingFile::Value,
                ..
            }
        );
        if !is_setting {
            reply.error(Errno::EROFS);
            return;
        }
        if self.config().read_only {
            reply.error(Errno::EROFS);
            return;
        }
        if !self.setattr_allowed(&node) {
            reply.error(Errno::EPERM);
            return;
        }
        if mode.is_some() || uid.is_some() || gid.is_some() {
            reply.error(Errno::EPERM);
            return;
        }
        let Some(size) = size else {
            reply.attr(&TTL, &self.attr(&node));
            return;
        };
        if size != 0 {
            reply.error(Errno::EINVAL);
            return;
        }
        match fh {
            Some(fh) => {
                if self.handle_kind(fh.0, ino.0).is_none() {
                    reply.error(Errno::EBADF);
                    return;
                }
                self.update_setting_handle(fh.0, Vec::new(), false, true);
            }
            None => {
                // A path-based truncate has no open handle. GOAL requires
                // truncation alone to leave the setting unchanged, so report
                // the canonical size instead of a synthetic zero.
                reply.attr(&TTL, &self.attr(&node));
                return;
            }
        }
        let mut attr = self.attr(&node);
        attr.size = 0;
        reply.attr(&TTL, &attr);
    }

    fn readlink(&self, _req: &Request, ino: INodeNo, reply: ReplyData) {
        if let Err(error) = self.require_session() {
            reply.error(error.errno());
            return;
        }
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Some(conversation) = node.kind.conversation_id()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        match &node.kind {
            NodeKind::EventsLink => {
                let target = self.event_socket().to_string_lossy().into_owned();
                reply.data(target.as_bytes());
            }
            NodeKind::AuthorLink { target, .. } => reply.data(target.as_bytes()),
            NodeKind::MessageAttachmentLink { target, .. } => reply.data(target.as_bytes()),
            _ => reply.error(Errno::EINVAL),
        }
    }

    fn open(
        &self,
        _req: &Request,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        if let Err(error) = self.require_session() {
            reply.error(error.errno());
            return;
        }
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Some(conversation) = node.kind.conversation_id()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        let wants_write = flags.acc_mode() != fuser::OpenAccMode::O_RDONLY;
        if node.kind.is_dir() {
            reply.error(Errno::EISDIR);
            return;
        }
        if node.kind.is_symlink() {
            reply.error(Errno::ELOOP);
            return;
        }
        let truncate = flags.0 & libc::O_TRUNC != 0;
        let append = flags.0 & libc::O_APPEND != 0;
        let generation = self.resync_generation();
        let handle = match self.block_on(self.open_node(&node, wants_write, truncate, append)) {
            Ok(handle) => handle,
            Err(error) => {
                reply.error(error.errno());
                return;
            }
        };
        let conversation = node.kind.conversation_id();
        if let Some(conversation) = conversation
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        let fh = self.store_handle(state::OpenHandle {
            ino: ino.0,
            conversation: conversation.map(str::to_owned),
            kind: handle,
            generation,
        });
        // The daemon must see new reads to recheck authorization, including
        // reads through handles opened before a permission change.
        let flags = if conversation.is_some()
            || self.inner.api.is_user()
            || matches!(node.kind, NodeKind::MediaQuota)
        {
            fuser::FopenFlags::FOPEN_DIRECT_IO
        } else {
            fuser::FopenFlags::empty()
        };
        reply.opened(FileHandle(fh), flags);
    }

    fn read(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        if let Err(error) = self.require_session() {
            reply.error(error.errno());
            return;
        }
        let generation = self.resync_generation();
        let Some(kind) = self.handle_kind(fh.0, ino.0) else {
            reply.error(Errno::EBADF);
            return;
        };
        let conversation = self.handle_conversation(fh.0, ino.0);
        if let Some(conversation) = conversation.as_deref()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        let size = usize::try_from(size).unwrap_or(usize::MAX);
        let result = match kind {
            OpenKind::Body(body) => {
                Ok(self.block_on(async { read_range(&body.lock().await.buffer, offset, size) }))
            }
            OpenKind::Static { data } => Ok(read_range(&data, offset, size)),
            OpenKind::Setting { buffer, .. } => Ok(read_range(&buffer, offset, size)),
            OpenKind::Attachment { info } => {
                self.block_on(self.read_attachment(fh.0, &info, offset, size))
            }
        };
        if self.inner.api.is_user() {
            let access = match conversation.as_deref() {
                Some(conversation) => self.require_conversation_read(conversation),
                None => self.require_session(),
            };
            if let Err(error) = access {
                reply.error(error.errno());
                return;
            }
            if generation != self.resync_generation() {
                reply.error(Errno::EBADF);
                return;
            }
        }
        match result {
            Ok(data) => reply.data(&data),
            Err(error) => reply.error(error.errno()),
        }
    }

    fn write(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        let handle = self.handle_kind(fh.0, ino.0);
        if let Some(OpenKind::Body(body)) = &handle {
            match self.block_on(async { body.lock().await.write(offset, data) }) {
                Ok(()) => reply.written(u32::try_from(data.len()).unwrap_or(u32::MAX)),
                Err(error) => reply.error(error.errno()),
            }
            return;
        }
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if !matches!(
            node.kind,
            NodeKind::Setting {
                file: SettingFile::Value,
                ..
            }
        ) {
            reply.error(Errno::EROFS);
            return;
        }
        let Some(OpenKind::Setting {
            mut buffer,
            uncertain,
            ..
        }) = handle
        else {
            reply.error(Errno::EBADF);
            return;
        };
        if uncertain {
            reply.error(Errno::EIO);
            return;
        }
        if data.is_empty() {
            reply.written(0);
            return;
        }
        let offset = usize::try_from(offset).unwrap_or(usize::MAX);
        if offset == 0 {
            buffer.clear();
        }
        if offset != buffer.len() {
            reply.error(Errno::EINVAL);
            return;
        }
        let Some(end) = buffer.len().checked_add(data.len()) else {
            reply.error(Errno::EFBIG);
            return;
        };
        if end > settings::MAX_SETTING_BYTES {
            reply.error(Errno::EFBIG);
            return;
        }
        buffer.extend_from_slice(data);
        let valid = std::str::from_utf8(&buffer).is_ok();
        self.update_setting_handle(fh.0, buffer, true, valid);
        reply.written(u32::try_from(data.len()).unwrap_or(u32::MAX));
    }

    fn flush(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        match self.block_on(self.flush_file(fh.0, ino.0)) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(error.errno()),
        }
    }

    fn fsync(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        match self.block_on(self.flush_file(fh.0, ino.0)) {
            Ok(()) => reply.ok(),
            Err(error) => reply.error(error.errno()),
        }
    }

    fn release(
        &self,
        _req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        if let Some(OpenKind::Setting { dirty: true, .. }) = self.handle_kind(fh.0, ino.0) {
            let result = self.block_on(self.flush_setting(fh.0, ino.0));
            let _ = self.take_handle(fh.0);
            match result {
                Ok(()) => reply.ok(),
                Err(error) => reply.error(error.errno()),
            }
            return;
        }
        let _ = self.take_handle(fh.0);
        reply.ok();
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Some(conversation) = node.kind.conversation_id()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        if !node.kind.is_dir() {
            reply.error(Errno::ENOTDIR);
            return;
        }
        if let Err(error) = self.block_on(self.ensure_children(ino.0, &node)) {
            reply.error(error.errno());
            return;
        }
        reply.opened(FileHandle(0), fuser::FopenFlags::empty());
    }

    fn readdir(
        &self,
        _req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        if let Err(error) = self.require_session() {
            reply.error(error.errno());
            return;
        }
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Some(conversation) = node.kind.conversation_id()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        if !node.kind.is_dir() {
            reply.error(Errno::ENOTDIR);
            return;
        }
        let result = match &node.kind {
            NodeKind::Messages(conversation) => {
                self.block_on(self.ensure_messages_page(ino.0, conversation, offset))
            }
            _ => self.block_on(self.ensure_children(ino.0, &node)),
        };
        if let Err(error) = result {
            reply.error(error.errno());
            return;
        }
        let children = {
            let tree = self.tree_snapshot();
            let mut entries = Vec::with_capacity(tree.children_in_order(ino.0).len() + 2);
            entries.push((ino.0, FileType::Directory, ".".to_owned()));
            entries.push((node.parent, FileType::Directory, "..".to_owned()));
            for child in tree.children_in_order(ino.0) {
                entries.push((child.ino, child.kind.file_type(), child.name.clone()));
            }
            entries
        };
        let start = usize::try_from(offset).unwrap_or(usize::MAX);
        for (index, (child_ino, kind, name)) in children.iter().enumerate().skip(start) {
            let next = (index + 1) as u64;
            if reply.add(INodeNo(*child_ino), next, *kind, name) {
                break;
            }
        }
        reply.ok();
    }

    fn releasedir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _flags: OpenFlags,
        reply: ReplyEmpty,
    ) {
        reply.ok();
    }

    fn statfs(&self, _req: &Request, _ino: INodeNo, reply: fuser::ReplyStatfs) {
        match rustix::fs::statvfs(self.runtime_dir()) {
            Ok(stat) => reply.statfs(
                stat.f_blocks,
                stat.f_bfree,
                stat.f_bavail,
                stat.f_files,
                stat.f_ffree,
                u32::try_from(stat.f_bsize).unwrap_or(4096),
                u32::try_from(stat.f_namemax).unwrap_or(255),
                u32::try_from(stat.f_frsize).unwrap_or(4096),
            ),
            Err(_) => reply.statfs(0, 0, 0, 0, 0, 4096, 255, 4096),
        }
    }

    // The mount is a read-only projection of server state. Mutations happen
    // through action executables and writable setting values, never through
    // ordinary directory operations.
    fn mknod(
        &self,
        _req: &Request,
        _parent: INodeNo,
        _name: &std::ffi::OsStr,
        _mode: u32,
        _umask: u32,
        _rdev: u32,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        reply.error(Errno::EROFS);
    }

    fn mkdir(
        &self,
        _req: &Request,
        _parent: INodeNo,
        _name: &std::ffi::OsStr,
        _mode: u32,
        _umask: u32,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        reply.error(Errno::EROFS);
    }

    fn unlink(&self, _req: &Request, _parent: INodeNo, _name: &std::ffi::OsStr, reply: ReplyEmpty) {
        reply.error(Errno::EROFS);
    }

    fn rmdir(&self, _req: &Request, _parent: INodeNo, _name: &std::ffi::OsStr, reply: ReplyEmpty) {
        reply.error(Errno::EROFS);
    }

    fn symlink(
        &self,
        _req: &Request,
        _parent: INodeNo,
        _link_name: &std::ffi::OsStr,
        _target: &std::path::Path,
        _owner: fuser::Owner,
        reply: ReplyEntry,
    ) {
        reply.error(Errno::EROFS);
    }

    fn rename(
        &self,
        _req: &Request,
        _parent: INodeNo,
        _name: &std::ffi::OsStr,
        _newparent: INodeNo,
        _newname: &std::ffi::OsStr,
        _flags: fuser::RenameFlags,
        _owner: Option<fuser::Owner>,
        reply: ReplyEmpty,
    ) {
        reply.error(Errno::EROFS);
    }

    fn link(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _newparent: INodeNo,
        _newname: &std::ffi::OsStr,
        reply: ReplyEntry,
    ) {
        reply.error(Errno::EROFS);
    }

    fn create(
        &self,
        _req: &Request,
        _parent: INodeNo,
        _name: &std::ffi::OsStr,
        _mode: u32,
        _umask: u32,
        _flags: i32,
        _kill_suid_gid: bool,
        _owner: fuser::Owner,
        reply: fuser::ReplyCreate,
    ) {
        reply.error(Errno::EROFS);
    }

    fn fallocate(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _offset: u64,
        _length: u64,
        _mode: i32,
        reply: ReplyEmpty,
    ) {
        reply.error(Errno::EROFS);
    }

    fn copy_file_range(
        &self,
        _req: &Request,
        _ino_in: INodeNo,
        _fh_in: FileHandle,
        _offset_in: u64,
        _ino_out: INodeNo,
        _fh_out: FileHandle,
        _offset_out: u64,
        _len: u64,
        _flags: fuser::CopyFileRangeFlags,
        reply: ReplyWrite,
    ) {
        // Let callers fall back to buffered reads and writes.
        reply.error(Errno::EOPNOTSUPP);
    }

    fn access(&self, _req: &Request, ino: INodeNo, mask: AccessFlags, reply: ReplyEmpty) {
        let Some(node) = self.node(ino.0) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Some(conversation) = node.kind.conversation_id()
            && let Err(error) = self.require_conversation_read(conversation)
        {
            reply.error(error.errno());
            return;
        }
        if mask.contains(AccessFlags::W_OK) {
            if self.config().read_only {
                reply.error(Errno::EROFS);
                return;
            }
            if self.mode_for(&node) & 0o200 == 0 {
                reply.error(Errno::EACCES);
                return;
            }
        }
        if mask.contains(AccessFlags::X_OK) && !node.kind.is_dir() {
            let executable = matches!(node.kind, NodeKind::Launcher { .. });
            if !executable {
                reply.error(Errno::EACCES);
                return;
            }
        }
        reply.ok();
    }
}

impl ChatFs {
    pub fn node(&self, ino: u64) -> Option<Node> {
        self.tree_snapshot().node(ino).cloned()
    }

    fn attr(&self, node: &Node) -> FileAttr {
        let kind = node.kind.file_type();
        let size = self.content_size(node);
        let now = SystemTime::now();
        let nlink = if kind == FileType::Directory {
            let tree = self.tree_snapshot();
            u32::try_from(tree.children_of(node.ino).len())
                .unwrap_or(u32::MAX)
                .saturating_add(2)
        } else {
            1
        };
        FileAttr {
            ino: INodeNo(node.ino),
            size,
            blocks: size.saturating_add(511) / 512,
            atime: now,
            mtime: now,
            ctime: now,
            crtime: now,
            kind,
            perm: self.mode_for(node),
            nlink,
            uid: self.uid(),
            gid: self.gid(),
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    async fn flush_file(&self, fh: u64, ino: u64) -> Result<()> {
        self.require_session()?;
        match self.handle_kind(fh, ino) {
            Some(OpenKind::Body(body)) => body.lock().await.flush(self).await,
            Some(OpenKind::Setting { .. }) => self.flush_setting(fh, ino).await,
            None if self.handle_has_writes(fh, ino) => Err(crate::error::Error::Io(
                std::io::Error::from_raw_os_error(libc::EBADF),
            )),
            _ => Ok(()),
        }
    }

    async fn open_node(
        &self,
        node: &Node,
        wants_write: bool,
        truncate: bool,
        append: bool,
    ) -> Result<OpenKind> {
        match &node.kind {
            NodeKind::MessageFile {
                conversation,
                message_id,
                file: MessageFile::Body,
                ..
            } => {
                self.open_body(conversation, message_id, wants_write, truncate, append)
                    .await
            }

            NodeKind::Setting {
                scope,
                kind,
                file: SettingFile::Value,
            } => {
                if (wants_write || truncate) && !self.setting_writable(scope, *kind) {
                    return Err(if self.config().read_only {
                        crate::error::Error::ReadOnly
                    } else {
                        crate::error::Error::Forbidden(
                            "this setting is read-only for the current credential".to_owned(),
                        )
                    });
                }
                let buffer = if truncate {
                    Vec::new()
                } else {
                    self.setting_value(scope, *kind).into_bytes()
                };
                Ok(OpenKind::Setting {
                    scope: scope.clone(),
                    kind: *kind,
                    buffer,
                    // Opening or truncating alone leaves the setting unchanged.
                    // Only bytes actually written make the handle dirty.
                    dirty: false,
                    valid: true,
                    uncertain: false,
                })
            }
            NodeKind::Attachment { media_id, .. }
            | NodeKind::MessageAttachment { media_id, .. } => {
                let info = self.refresh_media_info(media_id).await?;
                if info.expired {
                    return Err(crate::error::Error::not_found("attachment has expired"));
                }
                Ok(OpenKind::Attachment { info })
            }
            _ if wants_write || truncate => Err(crate::error::Error::ReadOnly),
            _ => Ok(OpenKind::Static {
                data: self.content(node).await?,
            }),
        }
    }

    fn event_socket(&self) -> &std::path::Path {
        &self.inner.event_socket
    }
}

fn read_range(data: &[u8], offset: u64, size: usize) -> Vec<u8> {
    let start = usize::try_from(offset).unwrap_or(usize::MAX);
    if start >= data.len() {
        return Vec::new();
    }
    let end = start.saturating_add(size).min(data.len());
    data[start..end].to_vec()
}
