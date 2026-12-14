//! Committing writable setting files.
//!
//! Writes only land in an in-memory buffer. The server is updated from `flush`,
//! which is what `close(2)` calls, so a failed write is reported by the close
//! instead of being silently accepted.

use crate::error::{Error, Result};
use crate::fs::content::COLOR_PALETTE;
use crate::fs::state::{ChatFs, OpenKind};
use crate::fs::tree::{Scope, SettingFile, SettingKind};

pub const MAX_SETTING_BYTES: usize = 16 * 1024;
const MAX_DISPLAY_NAME: usize = 256;

impl ChatFs {
    pub async fn flush_setting(&self, fh: u64, ino: u64) -> Result<()> {
        let Some(OpenKind::Setting { scope, kind, .. }) = self.handle_kind(fh, ino) else {
            return Ok(());
        };
        let lock = self.setting_lock(format!("{scope:?}/{kind:?}"));
        let _guard = lock.lock().await;
        let Some(OpenKind::Setting {
            buffer,
            dirty,
            valid,
            uncertain,
            ..
        }) = self.handle_kind(fh, ino)
        else {
            return Err(Error::Io(std::io::Error::from_raw_os_error(libc::EBADF)));
        };
        if uncertain {
            return Err(Error::Uncertain);
        }
        if !dirty {
            return Ok(());
        }
        if !valid {
            return Err(Error::invalid("setting is not valid UTF-8"));
        }
        let text = std::str::from_utf8(&buffer)
            .map_err(|_| Error::invalid("setting is not valid UTF-8"))?;
        let room_id = match &scope {
            Scope::Global => None,
            Scope::Room(conversation) => Some(conversation.as_str()),
        };
        if self.inner.api.is_user()
            && let Some(conversation) = room_id
        {
            self.require_conversation_read(conversation)?;
        } else {
            self.require_session()?;
        }
        let result = match kind {
            SettingKind::Color => {
                let color = normalize_color(text)?;
                self.inner.api.set_color(color.as_deref(), room_id).await
            }
            SettingKind::DisplayName => {
                let display_name = normalize_display_name(text)?;
                self.inner
                    .api
                    .set_display_name(display_name.as_deref(), room_id)
                    .await
            }
        };
        if matches!(result, Err(Error::Uncertain)) {
            self.mark_setting_uncertain(fh);
        }
        result?;
        let _ = self.refresh_snapshot().await;
        let canonical = self.setting_value(&scope, kind).into_bytes();
        self.update_setting_handle(fh, canonical, false, true);
        Ok(())
    }

    pub fn setting_file(node: &crate::fs::tree::Node) -> Option<(Scope, SettingKind)> {
        match &node.kind {
            crate::fs::tree::NodeKind::Setting {
                scope,
                kind,
                file: SettingFile::Value,
            } => Some((scope.clone(), *kind)),
            _ => None,
        }
    }
}

fn normalize_color(text: &str) -> Result<Option<String>> {
    let value = text.trim();
    let value = match value {
        "" | "default" | "inherit" => return Ok(None),
        value => value,
    };
    let normalized = value.to_ascii_lowercase();
    if !COLOR_PALETTE.contains(&normalized.as_str()) {
        return Err(Error::invalid(format!(
            "unknown color `{value}`; see options for the palette"
        )));
    }
    Ok(Some(normalized))
}

fn normalize_display_name(text: &str) -> Result<Option<String>> {
    let value = text.trim_end_matches(['\n', '\r']);
    if value.len() > MAX_DISPLAY_NAME {
        return Err(Error::invalid("display name is longer than 256 bytes"));
    }
    if value.chars().any(char::is_control) {
        return Err(Error::invalid("display name contains control characters"));
    }
    match value {
        "" | "default" | "inherit" => Ok(None),
        value => Ok(Some(value.to_owned())),
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn colors_accept_palette_and_reset_forms() {
        assert_eq!(
            normalize_color("blue\n").expect("blue"),
            Some("blue".to_owned())
        );
        assert_eq!(
            normalize_color("BLUE").expect("blue"),
            Some("blue".to_owned())
        );
        assert_eq!(normalize_color("inherit\n").expect("inherit"), None);
        assert_eq!(normalize_color("default").expect("default"), None);
    }

    #[test]
    fn invalid_colors_are_rejected() {
        assert!(normalize_color("chartreuse").is_err());
        assert!(normalize_color("blue green").is_err());
    }

    #[test]
    fn display_names_are_bounded_and_trim_newlines() {
        assert_eq!(
            normalize_display_name("Build Agent\n").expect("name"),
            Some("Build Agent".to_owned())
        );
        assert_eq!(normalize_display_name("inherit\n").expect("inherit"), None);
        assert!(normalize_display_name(&"x".repeat(MAX_DISPLAY_NAME + 1)).is_err());
        assert!(normalize_display_name("bad\u{1}name").is_err());
    }
}
