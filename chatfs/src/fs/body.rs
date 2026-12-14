//! Writable message bodies stage bytes per open and commit one edit on flush.

use std::sync::Arc;

use tokio::sync::Mutex;

use crate::backend::actions::{MAX_BODY_BYTES, edit_message};
use crate::error::{Error, Result};
use crate::fs::state::{ChatFs, OpenKind};
use crate::fs::tree::{MessageFile, Node, NodeKind};

pub struct BodyHandle {
    conversation: String,
    message_id: String,
    pub buffer: Vec<u8>,
    append: bool,
    dirty: bool,
    failed: bool,
    uncertain: bool,
}

impl BodyHandle {
    pub fn write(&mut self, offset: u64, data: &[u8]) -> Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let offset = if self.append {
            self.buffer.len()
        } else {
            usize::try_from(offset).unwrap_or(usize::MAX)
        };
        if offset > self.buffer.len() {
            self.failed = true;
            return Err(Error::invalid(
                "message bodies cannot contain sparse regions",
            ));
        }
        let end = offset.saturating_add(data.len());
        if end > MAX_BODY_BYTES {
            self.failed = true;
            return Err(Error::too_large("message body exceeds 16,000 bytes"));
        }
        self.buffer.resize(end.max(self.buffer.len()), 0);
        self.buffer[offset..end].copy_from_slice(data);
        self.dirty = true;
        Ok(())
    }

    fn truncate(&mut self, size: u64) -> Result<()> {
        let size = usize::try_from(size).unwrap_or(usize::MAX);
        if size > self.buffer.len() {
            self.failed = true;
            return Err(Error::invalid(
                "message bodies cannot contain sparse regions",
            ));
        }
        if size != self.buffer.len() {
            self.buffer.truncate(size);
            self.dirty = true;
        }
        Ok(())
    }

    pub async fn flush(&mut self, fs: &ChatFs) -> Result<()> {
        if self.uncertain {
            return Err(Error::Uncertain);
        }
        if self.failed {
            return Err(Error::invalid("a write to this message body failed"));
        }
        if !self.dirty {
            return Ok(());
        }
        let result = edit_message(fs, &self.conversation, &self.message_id, &self.buffer).await;
        if matches!(result, Err(Error::Uncertain)) {
            self.uncertain = true;
        }
        let output = result?;
        self.dirty = false;
        if output.starts_with("Pending.") {
            return Err(Error::Io(std::io::Error::from_raw_os_error(libc::EAGAIN)));
        }
        Ok(())
    }
}

impl ChatFs {
    pub async fn open_body(
        &self,
        conversation: &str,
        message_id: &str,
        writable: bool,
        truncate: bool,
        append: bool,
    ) -> Result<OpenKind> {
        if (writable || truncate) && self.config().read_only {
            return Err(Error::ReadOnly);
        }
        let message = self.message_by_id(conversation, message_id).await?;
        if (writable || truncate) && !self.can_modify_message(&message, "edit", conversation) {
            return Err(Error::permission("the account may not edit this message"));
        }
        let buffer = if truncate {
            Vec::new()
        } else {
            message.text.into_bytes()
        };
        if writable || truncate {
            Ok(OpenKind::Body(Arc::new(Mutex::new(BodyHandle {
                conversation: conversation.to_owned(),
                message_id: message_id.to_owned(),
                buffer,
                append,
                dirty: truncate,
                failed: false,
                uncertain: false,
            }))))
        } else {
            Ok(OpenKind::Static { data: buffer })
        }
    }

    pub async fn truncate_body(&self, node: &Node, fh: Option<u64>, size: u64) -> Result<u64> {
        let NodeKind::MessageFile {
            conversation,
            message_id,
            file: MessageFile::Body,
            ..
        } = &node.kind
        else {
            return Err(Error::ReadOnly);
        };
        let open = match fh {
            Some(fh) => self.handle_kind(fh, node.ino),
            None => Some(
                self.open_body(conversation, message_id, true, false, false)
                    .await?,
            ),
        };
        let Some(OpenKind::Body(body)) = open else {
            return Err(Error::Io(std::io::Error::from_raw_os_error(libc::EBADF)));
        };
        let mut body = body.lock().await;
        body.truncate(size)?;
        if fh.is_none() {
            body.flush(self).await?;
        }
        Ok(body.buffer.len() as u64)
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn overwrites_bytes_at_the_requested_offset_and_appends_at_eof() {
        let mut body = BodyHandle {
            conversation: String::new(),
            message_id: String::new(),
            buffer: b"original".to_vec(),
            append: false,
            dirty: false,
            failed: false,
            uncertain: false,
        };
        body.write(2, b"IG").expect("overwrite");
        assert_eq!(body.buffer, b"orIGinal");
        body.append = true;
        body.write(0, b"!").expect("append");
        assert_eq!(body.buffer, b"orIGinal!");
        assert!(body.dirty);
        body.append = false;
        assert!(body.write(20, b"x").is_err());
        assert_eq!(body.buffer, b"orIGinal!");
        assert!(body.failed);
    }
}
