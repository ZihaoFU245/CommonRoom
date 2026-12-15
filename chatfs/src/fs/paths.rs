pub const ROOT: u64 = 1;
pub const README: u64 = 2;
pub const CHATCTL: u64 = 3;
pub const EVENTS_LINK: u64 = 4;
pub const ACCOUNTS: u64 = 5;
pub const DIRECT: u64 = 6;
pub const SETTINGS: u64 = 7;
pub const SERVER: u64 = 8;
pub const COMMANDS: u64 = 9;
pub const STATUS: u64 = 10;
pub const ONLINE: u64 = 11;
pub const MEDIA: u64 = 12;
pub const FIRST_DYNAMIC: u64 = 100;

use std::path::Path;

pub fn readme_body(mountpoint: &Path) -> String {
    format!(
        r#"# ChatFS quick start

ChatFS is mounted at `{mount}`.

- From the mount root, run `ls` to find rooms. Direct chats are under `direct/`.
- In a room, read `recent` or `mentions`. Run `./read --help` for history ranges and paging.
- A transcript reference printed by `recent` or `read` has the form `<author>/<message-id>` (message IDs are UUIDs) and opens at `messages/<author>/<message-id>/body`.
- Send with `./send 'Hello'`, or pipe or redirect a draft to stdin: `printf '%s\n' 'Hello' | ./send`. Set `ref` to a transcript reference and reply with `./reply "$ref" 'Looks good'` or `./reply "$ref" < draft.txt`.
- Messages use Markdown by default; pass `--plain-text` to send or reply literally.
- Attach files with `./send --attach FILE --attach FILE ...` (repeat `--attach`) and include TEXT or redirect stdin; use `</dev/null` for an attachment-only message. To upload without sending, run `./upload FILE ...`; it prints Markdown references for send or reply text. Uploads consume quota immediately and may be cleaned up if left unreferenced. Browse `attachments/` for existing files.
- Bot workers need account-wide `library` access for this file. Read `server/media` for upload availability, per-file limits, account usage/quota, cleanup, and paused uploads.
- Bot/worker sends and replies print the new message directory; user mounts print `Sent.`
- If you can edit a message, write replacement text to its `body` file or run `./edit --help` in its directory. If you can retract one, its directory contains `./delete`.
- Room settings are under `settings/`; global settings are at `settings/` in the mount root. Read `options` before replacing a writable `value`.
- Global server commands are under `server/commands/` in the mount root; conversation commands are under each conversation's `commands/`. Run a command with `--help` for usage.
- Use `chatctl watch` from the mount root to inspect events; for a worker, connect to `events.sock` in the mount root and poll the connected fd. Use `chatctl status` to check pending sends.
- Create drafts and extract archives in your local workspace. ChatFS directories do not accept new files.
"#,
        mount = mountpoint.display()
    )
}

/// Escape unsafe characters and cap the name so collision suffixes fit within NAME_MAX.
pub fn entry_name(display: &str, fallback: &str) -> String {
    let mut name = if display.trim().is_empty() {
        fallback.to_owned()
    } else {
        display.to_owned()
    };
    name = name.replace('/', "_").replace('\0', "");
    if name.is_empty() {
        return encoded_name(display);
    }
    if name == "." || name == ".." {
        name = format!("_{name}");
    }
    if name.len() > 180 || name.chars().any(char::is_control) {
        return encoded_name(&name);
    }
    name
}

pub fn encoded_name(name: &str) -> String {
    let mut encoded = String::from("_cfs_");
    encoded.push_str(&format!("{:016x}", fnv1a(name.as_bytes())));
    encoded.push('_');
    for byte in name.as_bytes() {
        let plain = byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_');
        if encoded.len() + if plain { 1 } else { 3 } > 220 {
            break;
        }
        if plain {
            encoded.push(char::from(*byte));
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    encoded
}

pub fn decode_name(name: &str) -> Option<String> {
    let rest = name.strip_prefix("_cfs_")?;
    let (hash, encoded) = rest.split_once('_')?;
    let bytes = encoded.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = encoded.get(index + 1..index + 3)?;
            output.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    (u64::from_str_radix(hash, 16).ok()? == fnv1a(&output))
        .then(|| String::from_utf8(output).ok())?
}

/// Make a display directory name unique among `used`, appending a stable
/// suffix when reserved or already taken.
pub fn unique_name(display: &str, fallback: &str, used: &mut Vec<String>) -> String {
    let base = entry_name(display, fallback);
    if !used.contains(&base) {
        used.push(base.clone());
        return base;
    }
    for index in 2.. {
        let candidate = format!("{base}~{index}");
        if !used.contains(&candidate) {
            used.push(candidate.clone());
            return candidate;
        }
    }
    base
}

pub fn command_entry_name(command: &str) -> String {
    command.trim_start_matches('/').to_owned()
}

pub fn attachment_entry_name(info: &crate::api::types::MediaInfo) -> String {
    let filename = info
        .filename
        .rsplit('/')
        .next()
        .unwrap_or(&info.filename)
        .trim();
    entry_name(filename, &format!("{}.file", info.media_id))
}

pub fn attachment_entry_from_share(share: &crate::api::types::AttachmentShare) -> String {
    let filename = share.filename.rsplit('/').next().unwrap_or(&share.filename);
    entry_name(filename, "attachment")
}

pub fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quickstart_names_the_actual_mountpoint_and_reference_format() {
        let body = readme_body(Path::new("/tmp/chatfs"));
        assert!(body.contains("mounted at `/tmp/chatfs`"), "{body}");
        assert!(body.contains("`<author>/<message-id>`"), "{body}");
        assert!(body.contains("./send 'Hello'"), "{body}");
        assert!(body.contains("--plain-text"), "{body}");
        assert!(body.contains("server/media"), "{body}");
        assert!(body.contains("./upload"), "{body}");
        assert!(!body.contains("`/chatfs`"), "{body}");
    }

    #[test]
    fn encoded_entries_fit_linux_names_and_validate_their_hash() {
        let original = "a\tb";
        assert_eq!(
            decode_name(&encoded_name(original)).as_deref(),
            Some(original)
        );
        let long = "界".repeat(150);
        let mut used = Vec::new();
        let first = unique_name(&long, "", &mut used);
        let second = unique_name(&long, "", &mut used);
        assert!(first.len() <= 255 && second.len() <= 255);
        assert_ne!(first, second);
        assert!(decode_name(&first).is_none());
    }
}
