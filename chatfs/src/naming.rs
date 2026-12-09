use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::{OffsetDateTime, UtcOffset};

/// File names are a lossless-ish projection of server identifiers. Every byte
/// outside a conservative ASCII set is percent encoded, so `/`, NUL and control
/// bytes can never escape a path component. Components that would be `.` or
/// `..` are encoded too.
pub fn encode_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        let allowed = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b' ');
        if allowed {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push(hex_digit(byte >> 4));
            encoded.push(hex_digit(byte & 0x0f));
        }
    }
    if encoded.is_empty() {
        return "%00".to_owned();
    }
    if encoded == "." {
        return "%2E".to_owned();
    }
    if encoded == ".." {
        return "%2E%2E".to_owned();
    }
    truncate(encoded, value)
}

fn truncate(encoded: String, original: &str) -> String {
    if encoded.len() <= 200 {
        return encoded;
    }
    let mut hasher = DefaultHasher::new();
    original.hash(&mut hasher);
    let suffix = format!("~{:016x}", hasher.finish());
    let keep = 200usize.saturating_sub(suffix.len());
    let mut cut = keep;
    while !encoded.is_char_boundary(cut) {
        cut = cut.saturating_sub(1);
    }
    let mut output = encoded;
    output.truncate(cut);
    output.push_str(&suffix);
    output
}

fn hex_digit(value: u8) -> char {
    match value {
        0..=9 => char::from(b'0' + value),
        _ => char::from(b'a' + (value - 10)),
    }
}

/// Decode the escape form used by [`encode_component`]. Invalid escapes are
/// preserved verbatim rather than rejected.
pub fn decode_component(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
        {
            output.push((high << 4) | low);
            index += 3;
            continue;
        }
        output.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

fn hex_value(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

/// Root-level room directories share their namespace with the client's fixed
/// entries. A room whose escaped name collides with a fixed name gets a NUL
/// suffix, which cannot itself occur in a server name.
pub fn room_directory_name(room: &str) -> String {
    let encoded = encode_component(room);
    if is_reserved_root_name(&encoded) {
        format!("{encoded}%00")
    } else {
        encoded
    }
}

pub fn is_reserved_root_name(name: &str) -> bool {
    matches!(
        name,
        "README.md" | "chatctl" | "events.sock" | "accounts" | "direct" | "server" | "settings"
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MediaReference {
    pub id: String,
}

/// Collect `/api/media/<id>/file` links from message text. IDs are opaque and
/// limited to a conservative character set.
pub fn media_references(text: &str) -> Vec<MediaReference> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(index) = rest.find("/api/media/") {
        rest = &rest[index + "/api/media/".len()..];
        let id_len = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            .count();
        if id_len == 0 {
            continue;
        }
        let id = &rest[..id_len];
        let tail = &rest[id_len..];
        if tail.starts_with("/file") || tail.starts_with("/link") || tail.starts_with("/info") {
            let reference = MediaReference { id: id.to_owned() };
            if !found.contains(&reference) {
                found.push(reference);
            }
        }
    }
    found
}

fn local_time(seconds: u64) -> Option<OffsetDateTime> {
    let seconds = i64::try_from(seconds).ok()?;
    let value = OffsetDateTime::from_unix_timestamp(seconds).ok()?;
    let offset = UtcOffset::current_local_offset().unwrap_or(UtcOffset::UTC);
    Some(value.to_offset(offset))
}

pub fn clock_timestamp(seconds: u64) -> String {
    let Some(value) = local_time(seconds) else {
        return "??:??".to_owned();
    };
    value
        .format(format_description!("[hour]:[minute]"))
        .unwrap_or_else(|_| "??:??".to_owned())
}

pub fn local_timestamp(seconds: u64) -> String {
    let Some(value) = local_time(seconds) else {
        return "unknown".to_owned();
    };
    value
        .format(format_description!(
            "[year]-[month]-[day] [hour]:[minute]:[second]"
        ))
        .unwrap_or_else(|_| "unknown".to_owned())
}

pub fn rfc3339(seconds: u64) -> String {
    let Ok(seconds) = i64::try_from(seconds) else {
        return "unknown".to_owned();
    };
    let Ok(value) = OffsetDateTime::from_unix_timestamp(seconds) else {
        return "unknown".to_owned();
    };
    value
        .format(&Rfc3339)
        .unwrap_or_else(|_| "unknown".to_owned())
}

pub fn unique_name(display: &str, fallback: &str, used: &mut Vec<String>) -> String {
    crate::fs::paths::unique_name(display, fallback, used)
}

pub fn command_entry_name(command: &str) -> String {
    crate::fs::paths::command_entry_name(command)
}

pub fn attachment_entry_name(info: &crate::api::types::MediaInfo) -> String {
    crate::fs::paths::attachment_entry_name(info)
}

pub fn attachment_entry_from_share(share: &crate::api::types::AttachmentShare) -> String {
    crate::fs::paths::attachment_entry_from_share(share)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_path_separators_and_dot_names() {
        assert_eq!(encode_component("a/b"), "a%2fb");
        assert_eq!(encode_component(".."), "%2E%2E");
        assert_eq!(encode_component("hello world"), "hello world");
        assert_eq!(decode_component("a%2fb"), "a/b");
    }

    #[test]
    fn long_names_stay_within_name_max() {
        let name = "x".repeat(400);
        let encoded = encode_component(&name);
        assert!(encoded.len() <= 200);
        assert!(encoded.contains('~'));
    }

    #[test]
    fn reserved_room_names_are_escaped() {
        assert_eq!(room_directory_name("server"), "server%00");
        assert_eq!(room_directory_name("team"), "team");
    }

    #[test]
    fn finds_media_links_without_duplicates() {
        let refs = media_references("![a](/api/media/abc-1/file) ![b](/api/media/abc-1/file)");
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].id, "abc-1");
    }
}
