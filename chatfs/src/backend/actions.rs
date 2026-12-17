//! Action implementations shared by mounted launchers and `chatctl`.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::api::types::{CompletedUpload, Message};
use crate::error::{Error, Result};
use crate::fs::ChatFs;
use crate::fs::state::{ACTION_TIMEOUT, MAX_ATTACHMENT, MAX_STDIN, Pending, PendingOperation};

pub const READ_HELP: &str = "usage: read [--before REF] [--after REF] [--around REF] [--from REF] [--through REF] [--limit N]\n\nPrint a bounded room transcript. REF is an author/message-id reference from the transcript.\n";
pub const SEND_HELP: &str = "usage: send [--attach PATH]... [--reply REF] [--plain-text] [TEXT]

Send a message to the room. TEXT is one quoted argument; if omitted, read the
body from stdin. Messages use Markdown by default; pass --plain-text to send
text literally. Repeat --attach for each local file. Attachments are uploaded
before the message and inserted as Markdown references.
Use `--` before text that starts with a dash.

  ./send 'Hello'
  ./send --attach report.txt --attach screenshot.png 'Report attached'
  ./send --attach report.txt </dev/null
  ./send --plain-text 'Literal *text*'
  printf '%s\\n' 'Hello' | ./send
";

const REPLY_HELP: &str = "usage: reply [--attach PATH]... [--plain-text] [TEXT]

Reply to this message. Replies use Markdown by default; pass --plain-text to
send text literally. Quote text that contains spaces. Repeat --attach for each
local file. If TEXT is omitted, read the body from stdin.
Use `--` before text that starts with a dash.

  ./reply 'Looks good'
  ./reply --plain-text 'Literal *text*'
  ./reply < draft.txt
";
const ROOM_REPLY_HELP: &str = "usage: reply REF [--attach PATH]... [--plain-text] [TEXT]

Reply to a message in this conversation. REF is an author/message-id reference
from recent or read. You can also pass a message ID. Replies use Markdown by
default; pass --plain-text to send text literally. Quote text that contains
spaces. Repeat --attach for each local file. If TEXT is omitted, read the body
from stdin. Use `--` before text that starts with a dash.

  ./reply alice/550e8400-e29b-41d4-a716-446655440000 'Looks good'
  ./reply alice/550e8400-e29b-41d4-a716-446655440000 < draft.txt
";
const UPLOAD_HELP: &str = "usage: upload [--] PATH ...

Upload local files to this conversation and print Markdown references.
Uploads consume quota immediately. Unreferenced files may be cleaned up.
Include the references in send or reply text to attach the files.
Use -- before paths that start with a dash.

  ./upload /tmp/report.pdf /tmp/screenshot.png
";
const REACT_HELP: &str = "usage: react add|remove EMOJI

Set or clear your reaction on this message.
";
const EDIT_HELP: &str = "usage: edit [TEXT]

Replace this message with one quoted argument or read the replacement from stdin.
You can also write directly to the body file in this directory.

  ./edit 'Replacement text'
  ./edit < draft.txt
  printf '%s\\n' 'Replacement text' > body
";
const DELETE_HELP: &str = "usage: delete

Retract this message.
";

pub(super) fn help_requested(argv: &[String]) -> bool {
    argv.iter()
        .take_while(|arg| arg.as_str() != "--")
        .any(|arg| matches!(arg.as_str(), "--help" | "-h"))
}

pub async fn execute(
    fs: &ChatFs,
    action: &str,
    conversation: Option<&str>,
    message: Option<&str>,
    argv: &[String],
    stdin: &[u8],
    caller_cwd: Option<&std::path::Path>,
) -> Result<String> {
    if help_requested(argv) {
        return Ok(match action {
            "read" => READ_HELP.to_owned(),
            "send" => SEND_HELP.to_owned(),
            "reply" => REPLY_HELP.to_owned(),
            "room-reply" => ROOM_REPLY_HELP.to_owned(),
            "upload" => UPLOAD_HELP.to_owned(),
            "react" => REACT_HELP.to_owned(),
            "edit" => EDIT_HELP.to_owned(),
            "delete" => DELETE_HELP.to_owned(),
            _ if action.starts_with("native:") => {
                native_help(fs, &action["native:".len()..], conversation, argv).await?
            }
            _ => return Err(Error::invalid(format!("unknown action `{action}`"))),
        });
    }
    match action {
        "send" => send(fs, conversation, message, argv, stdin, false, caller_cwd).await,
        "reply" => send(fs, conversation, message, argv, stdin, true, caller_cwd).await,
        "room-reply" => {
            let (reference, args) = room_reply_args(argv)?;
            send(
                fs,
                conversation,
                Some(reference),
                args,
                stdin,
                true,
                caller_cwd,
            )
            .await
        }
        "read" => read(fs, conversation, argv).await,
        "upload" => upload(fs, conversation, argv, caller_cwd).await,
        "react" => react(fs, conversation, message, argv).await,
        "edit" => {
            let conversation = conversation_id(fs, conversation)?;
            let message = message.ok_or_else(|| Error::invalid("edit requires a message path"))?;
            let body = edit_text_arg(argv)?.map_or(stdin, str::as_bytes);
            edit_message(fs, &conversation, message, body).await
        }
        "delete" => delete(fs, conversation, message).await,
        action if action.starts_with("native:") => {
            native(fs, &action["native:".len()..], conversation, argv).await
        }
        _ => Err(Error::invalid(format!("unknown action `{action}`"))),
    }
}

pub fn read_stdin(action: &str, argv: &[String]) -> Result<Vec<u8>> {
    if !matches!(action, "send" | "reply" | "room-reply" | "edit") || help_requested(argv) {
        return Ok(Vec::new());
    }

    let stdin = std::io::stdin();
    if matches!(action, "send" | "reply" | "room-reply") {
        let reply = action != "send";
        let args = if action == "room-reply" {
            room_reply_args(argv)?.1
        } else {
            argv
        };
        let options = parse_send_args(args, reply)?;
        if options.text.is_some() {
            return Ok(Vec::new());
        }
        if reply && std::io::IsTerminal::is_terminal(&stdin) {
            if options.attachments.is_empty() {
                return Err(Error::invalid(
                    "reply needs TEXT or redirected stdin. See reply --help",
                ));
            }
            return Ok(Vec::new());
        }
    }
    if action == "edit" {
        if edit_text_arg(argv)?.is_some() {
            return Ok(Vec::new());
        }
        if std::io::IsTerminal::is_terminal(&stdin) {
            return Err(Error::invalid(
                "edit needs TEXT or redirected stdin. See edit --help",
            ));
        }
    }
    let mut data = Vec::new();
    stdin
        .take(u64::try_from(MAX_STDIN + 1).unwrap_or(u64::MAX))
        .read_to_end(&mut data)
        .map_err(|error| Error::invalid(format!("cannot read stdin: {error}")))?;
    if data.len() > MAX_STDIN {
        return Err(Error::invalid(format!("stdin exceeds {MAX_STDIN} bytes")));
    }
    Ok(data)
}

fn body_text(stdin: &[u8]) -> Result<String> {
    let text = std::str::from_utf8(stdin)
        .map_err(|_| Error::invalid("message body is not valid UTF-8"))?;
    if text.trim_end_matches(['\n', '\r']).is_empty() {
        return Err(Error::invalid("message body is empty"));
    }
    Ok(text.trim_end_matches(['\n', '\r']).to_owned())
}

fn require_writable(fs: &ChatFs) -> Result<()> {
    if fs.config().read_only {
        return Err(Error::ReadOnly);
    }
    Ok(())
}

fn conversation_id(fs: &ChatFs, conversation: Option<&str>) -> Result<String> {
    let id = conversation
        .filter(|id| !id.is_empty())
        .ok_or_else(|| Error::invalid("this action requires a conversation"))?;
    fs.resolve_conversation(id)
        .ok_or_else(|| Error::not_found("conversation is not visible"))
}

#[derive(Default)]
struct SendOptions<'a> {
    attachments: Vec<&'a Path>,
    reply_to: Option<String>,
    text: Option<&'a str>,
    plain_text: bool,
}

fn room_reply_args(argv: &[String]) -> Result<(&str, &[String])> {
    let (reference, args) = argv
        .split_first()
        .filter(|(reference, _)| !reference.starts_with('-') && !reference.is_empty())
        .ok_or_else(|| Error::invalid("reply needs a message reference. See reply --help"))?;
    let (author, id) = reference
        .split_once('/')
        .map_or((None, reference.as_str()), |(author, id)| {
            (Some(author), id)
        });
    if author.is_some_and(str::is_empty) || id.is_empty() || id.contains('/') {
        return Err(Error::invalid(
            "use an author/message-id reference or a message ID",
        ));
    }
    Ok((reference, args))
}

fn parse_send_args(argv: &[String], reply: bool) -> Result<SendOptions<'_>> {
    let mut options = SendOptions::default();
    let mut args = argv.iter().map(String::as_str);
    let mut positional_only = false;
    while let Some(arg) = args.next() {
        match arg {
            "--" if !positional_only => positional_only = true,
            "--attach" if !positional_only => {
                let path = args
                    .next()
                    .ok_or_else(|| Error::invalid("--attach needs a path"))?;
                options.attachments.push(Path::new(path));
            }
            "--reply" if !positional_only => {
                let reference = args
                    .next()
                    .ok_or_else(|| Error::invalid("--reply needs a message reference"))?;
                options.reply_to = Some(reference_id(reference));
            }
            "--plain-text" if !positional_only => options.plain_text = true,
            text if positional_only || !text.starts_with('-') => {
                if options.text.replace(text).is_some() {
                    let command = if reply { "reply" } else { "send" };
                    return Err(Error::invalid(format!(
                        "{command} accepts one text argument. Quote text that contains spaces"
                    )));
                }
            }
            other => {
                let command = if reply { "reply" } else { "send" };
                return Err(Error::invalid(format!(
                    "unknown {command} argument `{other}`. See {command} --help"
                )));
            }
        }
    }
    if options.plain_text && !options.attachments.is_empty() {
        return Err(Error::invalid(
            "--plain-text cannot be combined with attachments; attachments are inserted as Markdown references",
        ));
    }
    Ok(options)
}

async fn send(
    fs: &ChatFs,
    conversation: Option<&str>,
    message: Option<&str>,
    argv: &[String],
    stdin: &[u8],
    reply: bool,
    caller_cwd: Option<&std::path::Path>,
) -> Result<String> {
    require_writable(fs)?;
    let conversation = conversation_id(fs, conversation)?;
    if !fs.room_permission(&conversation, if reply { "reply" } else { "send" }) {
        return Err(Error::permission(
            "the account may not send in this conversation",
        ));
    }
    let SendOptions {
        attachments,
        mut reply_to,
        text,
        plain_text,
    } = parse_send_args(argv, reply)?;
    let markdown = !plain_text;
    if reply {
        let target = message
            .filter(|id| !id.is_empty())
            .ok_or_else(|| Error::invalid("reply requires a message path"))?;
        let target = fs.message_by_id(&conversation, target).await?;
        reply_to = Some(target.id);
    }
    let mut text = match text {
        Some(text) => body_text(text.as_bytes())?,
        None => match body_text(stdin) {
            Ok(text) => text,
            Err(_) if !attachments.is_empty() => String::new(),
            Err(error) => return Err(error),
        },
    };
    let references = upload_files(fs, &conversation, attachments.into_iter(), caller_cwd).await?;
    if !references.is_empty() {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&references.join("\n\n"));
    }
    if text.trim().is_empty() {
        return Err(Error::invalid(
            "message body and attachment list are both empty",
        ));
    }
    if fs.inner.api.is_user() {
        let operation = match reply_to {
            Some(id) => serde_json::json!({"kind": "reply", "id": id, "text": text}),
            None => serde_json::json!({"kind": "send", "text": text}),
        };
        fs.inner
            .api
            .browser_operation(&conversation, operation, markdown)
            .await?;
        fs.invalidate_tail(&conversation).await;
        return Ok("Sent.\n".to_owned());
    }
    let key = uuid::Uuid::new_v4().to_string();
    fs.add_pending(Pending {
        key: key.clone(),
        description: format!("send to {conversation}"),
        since: crate::api::types::unix_seconds(),
        deadline: crate::api::types::unix_seconds().saturating_add(ACTION_TIMEOUT.as_secs()),
        operation: PendingOperation::Send {
            conversation: conversation.clone(),
            text: text.clone(),
            reply_to: reply_to.clone(),
            markdown,
        },
    })?;
    let api = fs.inner.api.clone();
    let future_conversation = conversation.to_owned();
    let future_text = text.clone();
    let future_reply = reply_to.clone();
    let future_key = key.clone();
    let future = async move {
        api.send_message(
            &future_conversation,
            &future_text,
            future_reply.as_deref(),
            markdown,
            &future_key,
        )
        .await
    };
    match tokio::time::timeout(ACTION_TIMEOUT, future).await {
        Ok(Ok(sent)) => {
            fs.remove_pending(&key);
            let known = fs
                .tail_messages(&conversation)
                .await
                .iter()
                .any(|message| message.id == sent.message.id);
            let sent_message = sent.message;
            let mentions = fs.mentions_account(&sent_message);
            fs.insert_message(&conversation, sent_message.clone()).await;
            let path = fs.message_path(&conversation, &sent_message);
            if !known {
                fs.publish_event(format!("message\t{path}\n"));
                if mentions {
                    fs.publish_event(format!("mention\t{path}\n"));
                }
            }
            Ok(format!("{}\n", fs.mountpoint().join(path).display()))
        }
        Ok(Err(error)) if outcome_unknown(&error) => {
            spawn_send_retry(fs, conversation, text, reply_to, markdown, key);
            Ok("Pending. Check `chatctl status` for the result.\n".to_owned())
        }
        Ok(Err(error)) => {
            fs.remove_pending(&key);
            Err(error)
        }
        Err(_) => {
            spawn_send_retry(fs, conversation, text, reply_to, markdown, key);
            Ok("Pending. Check `chatctl status` for the result.\n".to_owned())
        }
    }
}

const RETRY_DELAYS_SECS: &[u64] = &[1, 2, 4, 8, 15, 30];

fn spawn_send_retry(
    fs: &ChatFs,
    conversation: String,
    text: String,
    reply_to: Option<String>,
    markdown: bool,
    key: String,
) {
    let api = fs.inner.api.clone();
    let fs = fs.clone();
    tokio::spawn(async move {
        for (attempt, &delay) in RETRY_DELAYS_SECS.iter().enumerate() {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
            }
            match api
                .send_message(&conversation, &text, reply_to.as_deref(), markdown, &key)
                .await
            {
                Ok(sent) => {
                    fs.remove_pending(&key);
                    fs.insert_message(&conversation, sent.message).await;
                    return;
                }
                Err(error) if !outcome_unknown(&error) => {
                    fs.remove_pending(&key);
                    tracing::warn!(%error, %key, "pending send rejected terminally");
                    return;
                }
                Err(error) => {
                    tracing::debug!(%error, %key, attempt = attempt + 1, "pending send retry deferred");
                }
            }
        }
        tracing::warn!(%key, "pending send exhausted background retries; check chatctl status");
    });
}

fn attachment_kind(content_type: &str) -> Option<&'static str> {
    if content_type.starts_with("audio/") {
        Some("audio")
    } else if content_type.starts_with("video/") {
        Some("video")
    } else if content_type == "text/html" {
        Some("html")
    } else if content_type == "image/svg+xml" {
        Some("svg")
    } else {
        None
    }
}

fn media_markdown(media: &CompletedUpload, fallback_filename: &str) -> String {
    let filename = if media.filename.is_empty() {
        fallback_filename
    } else {
        &media.filename
    };
    let label: String = filename
        .chars()
        .map(|character| {
            if matches!(character, '\\' | '[' | ']' | '<' | '>' | '\r' | '\n') {
                '_'
            } else {
                character
            }
        })
        .collect();
    let kind = attachment_kind(&media.content_type);
    let image = media.content_type.starts_with("image/") && kind != Some("svg");
    let path = &media.path;
    let title = kind.map_or_else(String::new, |kind| format!(" \"media:{kind}\""));
    let prefix = if image { "!" } else { "" };
    format!("{prefix}[{label}]({path}{title})")
}

fn upload_paths(argv: &[String]) -> Result<Vec<&str>> {
    let mut literal = false;
    let mut paths = Vec::new();
    for arg in argv {
        if arg == "--" && !literal {
            literal = true;
        } else if literal || !arg.starts_with('-') {
            paths.push(arg.as_str());
        } else {
            return Err(Error::invalid(format!(
                "unknown upload argument `{arg}`. See upload --help"
            )));
        }
    }
    if paths.is_empty() {
        return Err(Error::invalid("upload needs at least one file path"));
    }
    Ok(paths)
}

async fn upload(
    fs: &ChatFs,
    conversation: Option<&str>,
    argv: &[String],
    caller_cwd: Option<&Path>,
) -> Result<String> {
    require_writable(fs)?;
    let conversation = conversation_id(fs, conversation)?;
    if !fs.can_upload(&conversation) {
        return Err(Error::permission(
            "the account may not upload in this conversation",
        ));
    }
    let paths = upload_paths(argv)?;
    let references =
        upload_files(fs, &conversation, paths.iter().map(Path::new), caller_cwd).await?;
    Ok(format!("{}\n", references.join("\n")))
}

async fn upload_files<'a>(
    fs: &ChatFs,
    conversation: &str,
    paths: impl Iterator<Item = &'a Path>,
    caller_cwd: Option<&Path>,
) -> Result<Vec<String>> {
    // Check all local paths before reserving any server quota.
    let sources = paths
        .map(|path| attachment_source(path, caller_cwd))
        .collect::<Result<Vec<_>>>()?;
    let mut references = Vec::new();
    for (resolved, size) in sources {
        let filename = resolved.file_name().unwrap_or_default().to_string_lossy();
        let result = fs
            .inner
            .api
            .upload_file(conversation, &filename, &resolved, size)
            .await;
        #[cfg(target_os = "macos")]
        fs.inner.quota_snapshot.lock().await.take();
        let completed = match result {
            Ok(media) => media,
            Err(error) if references.is_empty() => return Err(error),
            Err(error) => {
                return Err(Error::invalid(format!(
                    "Upload failed for {filename}: {error}\nAlready uploaded:\n{}",
                    references.join("\n")
                )));
            }
        };
        references.push(media_markdown(&completed, &filename));
    }
    Ok(references)
}

fn attachment_source(path: &Path, caller_cwd: Option<&Path>) -> Result<(PathBuf, u64)> {
    let resolved = if path.is_absolute() {
        path.to_path_buf()
    } else {
        caller_cwd
            .map(Path::to_path_buf)
            .or_else(|| std::env::current_dir().ok())
            .ok_or_else(|| Error::invalid("cannot determine the caller's working directory"))?
            .join(path)
    };
    let metadata = std::fs::metadata(&resolved).map_err(|error| {
        Error::invalid(format!("cannot stat `{}`: {error}", resolved.display()))
    })?;
    if !metadata.is_file() {
        return Err(Error::invalid(format!(
            "`{}` is not a file",
            resolved.display()
        )));
    }
    if metadata.len() > MAX_ATTACHMENT {
        return Err(Error::invalid(format!(
            "attachment `{}` exceeds {MAX_ATTACHMENT} bytes",
            resolved.display()
        )));
    }
    Ok((resolved, metadata.len()))
}

async fn read(fs: &ChatFs, conversation: Option<&str>, argv: &[String]) -> Result<String> {
    let conversation = conversation_id(fs, conversation)?;
    let mut limit = 50u32;
    let mut before = None;
    let mut after = None;
    let mut around = None;
    let mut from = None;
    let mut through = None;
    let mut index = 0usize;
    while index < argv.len() {
        match argv[index].as_str() {
            "--limit" => {
                index += 1;
                let value = argv
                    .get(index)
                    .ok_or_else(|| Error::invalid("--limit needs a number"))?;
                limit = value
                    .parse::<u32>()
                    .ok()
                    .filter(|limit| (1..=100).contains(limit))
                    .ok_or_else(|| Error::invalid("--limit must be between 1 and 100"))?;
            }
            "--before" | "--after" | "--around" | "--from" | "--through" => {
                let flag = argv[index].clone();
                index += 1;
                let reference = argv
                    .get(index)
                    .ok_or_else(|| Error::invalid(format!("{flag} needs a message reference")))?;
                let id = reference_id(reference);
                match flag.as_str() {
                    "--before" => before = Some(id),
                    "--after" => after = Some(id),
                    "--around" => around = Some(id),
                    "--from" => from = Some(id),
                    "--through" => through = Some(id),
                    _ => {}
                }
            }
            other => return Err(Error::invalid(format!("unknown read argument `{other}`"))),
        }
        index += 1;
    }
    let cursor_count = [before.is_some(), after.is_some(), around.is_some()]
        .into_iter()
        .filter(|present| *present)
        .count();
    if cursor_count > 1 || (cursor_count > 0 && (from.is_some() || through.is_some())) {
        return Err(Error::invalid(
            "use one of --before, --after, --around, or the --from/--through range",
        ));
    }
    if from.is_some() || through.is_some() {
        let from_seq = resolve_sequence(fs, &conversation, from).await?;
        let through_seq = resolve_sequence(fs, &conversation, through).await?;
        if from_seq
            .zip(through_seq)
            .is_some_and(|(from, through)| from > through)
        {
            return Err(Error::invalid("--from must not be newer than --through"));
        }
        let history = fs
            .inner
            .api
            .history_bounds(&conversation, limit, from_seq, through_seq)
            .await?;
        return Ok(render_history(
            fs,
            &conversation,
            &history.messages,
            through_seq,
        ));
    }
    let before = resolve_sequence(fs, &conversation, before).await?;
    let after = resolve_sequence(fs, &conversation, after).await?;
    let around = resolve_sequence(fs, &conversation, around).await?;
    let history = fs
        .inner
        .api
        .history(&conversation, limit, before, after, around)
        .await?;
    Ok(render_history(fs, &conversation, &history.messages, None))
}

async fn resolve_sequence(
    fs: &ChatFs,
    conversation: &str,
    id: Option<String>,
) -> Result<Option<u64>> {
    match id {
        None => Ok(None),
        Some(id) => Ok(Some(fs.message_by_id(conversation, &id).await?.sequence)),
    }
}

fn render_history(
    fs: &ChatFs,
    conversation: &str,
    messages: &[Message],
    through: Option<u64>,
) -> String {
    let filtered: Vec<&Message> = messages
        .iter()
        .filter(|message| through.is_none_or(|through| message.sequence <= through))
        .collect();
    let out = fs.transcript_refs(conversation, &filtered);
    if out.is_empty() {
        format!("# no messages in {conversation}\n")
    } else {
        out
    }
}

async fn react(
    fs: &ChatFs,
    conversation: Option<&str>,
    message: Option<&str>,
    argv: &[String],
) -> Result<String> {
    require_writable(fs)?;
    let conversation = conversation_id(fs, conversation)?;
    let message = message
        .filter(|id| !id.is_empty())
        .ok_or_else(|| Error::invalid("react requires a message path"))?;
    if !fs.room_permission(&conversation, "react") {
        return Err(Error::permission(
            "the bot may not react in this conversation",
        ));
    }
    let (active, emoji) = match (argv.first().map(String::as_str), argv.get(1)) {
        (Some("add"), Some(emoji)) => (true, emoji.clone()),
        (Some("remove"), Some(emoji)) => (false, emoji.clone()),
        _ => return Err(Error::invalid("usage: react add|remove EMOJI")),
    };
    reaction_action(fs, &conversation, message, &emoji, active).await
}

fn edit_text_arg(argv: &[String]) -> Result<Option<&str>> {
    let literal = argv.first().is_some_and(|arg| arg == "--");
    match if literal { &argv[1..] } else { argv } {
        [] => Ok(None),
        [text] if literal || !text.starts_with('-') => Ok(Some(text)),
        _ => Err(Error::invalid(
            "edit accepts one quoted text argument. Use -- before text starting with a dash",
        )),
    }
}

pub(crate) const MAX_MESSAGE_CHARS: usize = 4_000;
pub(crate) const MAX_BODY_BYTES: usize = MAX_MESSAGE_CHARS * 4;

pub(crate) async fn edit_message(
    fs: &ChatFs,
    conversation: &str,
    message_id: &str,
    body: &[u8],
) -> Result<String> {
    require_writable(fs)?;
    let target = fs.message_by_id(conversation, message_id).await?;
    if !fs.can_modify_message(&target, "edit", conversation) {
        return Err(Error::permission("the account may not edit this message"));
    }
    let text = std::str::from_utf8(body)
        .map_err(|_| Error::invalid("message body is not valid UTF-8"))?
        .trim();
    if text.is_empty() || text.contains('\0') {
        return Err(Error::invalid(
            "message body must contain nonempty text without NUL bytes",
        ));
    }
    if text.chars().count() > MAX_MESSAGE_CHARS {
        return Err(Error::too_large("message body exceeds 4,000 characters"));
    }
    if target.text == text {
        return Ok("Edited.\n".to_owned());
    }
    let command = format!("/edit {} {}", target.id, text);
    let path = fs.message_path(conversation, &target);
    let output = if fs.inner.api.is_user() {
        fs.inner
            .api
            .browser_operation(
                conversation,
                serde_json::json!({"kind": "edit", "id": target.id, "text": text}),
                target.markdown,
            )
            .await?
    } else {
        command_action_text(
            fs,
            Some(conversation),
            command,
            format!("edit {}", target.id),
            "Edited.\n",
        )
        .await?
    };
    if output.starts_with("Pending.") {
        return Ok(output);
    }
    if let Err(error) = fs.reload_message(conversation, &target.id).await {
        tracing::debug!(%error, "edited message could not be refreshed");
    }
    fs.publish_event(format!("edit\t{path}\n"));
    Ok("Edited.\n".to_owned())
}

async fn delete(fs: &ChatFs, conversation: Option<&str>, message: Option<&str>) -> Result<String> {
    require_writable(fs)?;
    let conversation = conversation_id(fs, conversation)?;
    let message = message
        .filter(|id| !id.is_empty())
        .ok_or_else(|| Error::invalid("delete requires a message path"))?;
    let target = fs.message_by_id(&conversation, message).await?;
    if !fs.can_modify_message(&target, "delete", &conversation) {
        return Err(Error::permission(
            "the account may not retract this message",
        ));
    }
    let path = fs.message_path(&conversation, &target);
    let output = if fs.inner.api.is_user() {
        fs.inner
            .api
            .browser_operation(
                &conversation,
                serde_json::json!({"kind": "retract", "id": target.id}),
                false,
            )
            .await?
    } else {
        command_action_text(
            fs,
            Some(&conversation),
            format!("/retract {}", target.id),
            format!("retract {}", target.id),
            "Retracted.\n",
        )
        .await?
    };
    if output.starts_with("Pending.") {
        return Ok(output);
    }
    fs.remove_message(&conversation, &target.id).await;
    fs.publish_event(format!("delete\t{path}\n"));
    Ok("Retracted.\n".to_owned())
}

async fn command_action_text(
    fs: &ChatFs,
    conversation: Option<&str>,
    command: String,
    description: String,
    success: &'static str,
) -> Result<String> {
    let key = uuid::Uuid::new_v4().to_string();
    if fs.inner.api.is_user() {
        let result = fs
            .inner
            .api
            .execute_command(conversation, &command, &key)
            .await?;
        return if result.result.trim().is_empty() {
            Ok(success.to_owned())
        } else {
            Ok(format!("{}\n", result.result.trim_end_matches('\n')))
        };
    }
    fs.add_pending(Pending {
        key: key.clone(),
        description,
        since: crate::api::types::unix_seconds(),
        deadline: crate::api::types::unix_seconds().saturating_add(ACTION_TIMEOUT.as_secs()),
        operation: PendingOperation::Command {
            conversation: conversation.map(str::to_owned),
            command: command.clone(),
        },
    })?;
    let api = fs.inner.api.clone();
    let future_conversation = conversation.map(str::to_owned);
    let retry_conversation = future_conversation.clone();
    let future_command = command.clone();
    let future_key = key.clone();
    let future = async move {
        api.execute_command(future_conversation.as_deref(), &future_command, &future_key)
            .await
    };
    match tokio::time::timeout(ACTION_TIMEOUT, future).await {
        Ok(Ok(result)) => {
            fs.remove_pending(&key);
            let output = if result.result.trim().is_empty() {
                success.to_owned()
            } else if result.result.ends_with('\n') {
                result.result
            } else {
                format!("{}\n", result.result)
            };
            Ok(output)
        }
        Ok(Err(error)) if outcome_unknown(&error) => {
            spawn_command_retry(fs, retry_conversation, command, key);
            Ok("Pending. Check `chatctl status` for the result.\n".to_owned())
        }
        Ok(Err(error)) => {
            fs.remove_pending(&key);
            Err(error)
        }
        Err(_) => {
            spawn_command_retry(fs, retry_conversation, command, key);
            Ok("Pending. Check `chatctl status` for the result.\n".to_owned())
        }
    }
}

fn spawn_command_retry(fs: &ChatFs, conversation: Option<String>, command: String, key: String) {
    let api = fs.inner.api.clone();
    let fs = fs.clone();
    tokio::spawn(async move {
        for (attempt, &delay) in RETRY_DELAYS_SECS.iter().enumerate() {
            if attempt > 0 {
                tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
            }
            match api
                .execute_command(conversation.as_deref(), &command, &key)
                .await
            {
                Ok(_) => {
                    fs.remove_pending(&key);
                    return;
                }
                Err(error) if !outcome_unknown(&error) => {
                    fs.remove_pending(&key);
                    tracing::warn!(%error, %key, "pending command failed terminally");
                    return;
                }
                Err(error) => {
                    tracing::debug!(%error, %key, attempt = attempt + 1, "pending command retry deferred");
                }
            }
        }
        tracing::warn!(%key, "pending command exhausted background retries; check chatctl status");
    });
}

async fn reaction_action(
    fs: &ChatFs,
    conversation: &str,
    message: &str,
    emoji: &str,
    active: bool,
) -> Result<String> {
    let success = if active {
        "Reaction added.\n"
    } else {
        "Reaction removed.\n"
    };
    let target = fs.message_by_id(conversation, message).await?;
    let message_id = target.id.clone();
    let path = fs.message_path(conversation, &target);
    if fs.inner.api.is_user() {
        fs.inner.api.browser_operation(
            conversation,
            serde_json::json!({"kind": "react", "id": message_id, "reaction": emoji, "active": active}),
            false,
        ).await?;
    } else {
        fs.inner
            .api
            .set_reaction(conversation, &message_id, emoji, active)
            .await?;
    }
    if let Err(error) = fs.reload_message(conversation, &message_id).await {
        tracing::debug!(%error, "reaction update could not be refreshed");
    }
    fs.publish_event(format!("reaction\t{path}\n"));
    Ok(success.to_owned())
}

fn outcome_unknown(error: &Error) -> bool {
    match error {
        Error::Unavailable(_) | Error::Io(_) | Error::Json(_) => true,
        Error::Http { status, .. } => *status >= 500 || matches!(*status, 408 | 409 | 429),
        _ => false,
    }
}

pub async fn recover_pending(fs: ChatFs) {
    for pending in fs.pending_entries() {
        let key = pending.key.clone();
        if !pending.replayable_at(crate::api::types::unix_seconds()) {
            tracing::warn!(%key, "pending operation needs review before retrying");
            continue;
        }
        match pending.operation {
            PendingOperation::Send {
                conversation,
                text,
                reply_to,
                markdown,
            } => {
                match fs
                    .inner
                    .api
                    .send_message(&conversation, &text, reply_to.as_deref(), markdown, &key)
                    .await
                {
                    Ok(_) => fs.remove_pending(&key),
                    Err(error) => {
                        tracing::warn!(%error, %key, "pending send could not be reconciled");
                    }
                }
            }
            PendingOperation::Command {
                conversation,
                command,
            } => {
                match fs.inner.api.command_receipt(&key).await {
                    Ok(receipt) => {
                        if let Some("succeeded" | "failed") =
                            receipt.get("state").and_then(|state| state.as_str())
                        {
                            fs.remove_pending(&key);
                            continue;
                        }
                    }
                    Err(error) => {
                        tracing::debug!(%error, %key, "command receipt unavailable");
                    }
                }
                match fs
                    .inner
                    .api
                    .execute_command(conversation.as_deref(), &command, &key)
                    .await
                {
                    Ok(_) => fs.remove_pending(&key),
                    Err(error) => {
                        tracing::warn!(%error, %key, "pending command could not be reconciled");
                    }
                }
            }
            PendingOperation::Reaction { .. } | PendingOperation::Unknown => {}
        }
    }
}

fn native_arguments(argv: &[String]) -> Result<(Option<&str>, Vec<&str>)> {
    let mut scope = None;
    let mut words = Vec::new();
    let mut args = argv.iter().map(String::as_str);
    while let Some(word) = args.next() {
        match word {
            "--" => {
                words.extend(args);
                break;
            }
            "--in" => {
                if scope.is_some() {
                    return Err(Error::invalid("--in can only be supplied once"));
                }
                scope = Some(
                    args.next()
                        .filter(|value| !value.is_empty() && !value.starts_with('-'))
                        .ok_or_else(|| Error::invalid("--in requires a conversation or @global"))?,
                );
            }
            _ => words.push(word),
        }
    }
    Ok((scope, words))
}

fn native_scope(fs: &ChatFs, selected: Option<&str>) -> Result<Option<String>> {
    match selected {
        None | Some("@global") => Ok(None),
        Some(value) => {
            let mounted_path = Path::new(value);
            if mounted_path.starts_with(fs.mountpoint()) {
                return fs
                    .conversation_for_cwd(Some(mounted_path))
                    .map(Some)
                    .ok_or_else(|| Error::not_found("conversation is not visible"));
            }
            let path;
            let name = if value.starts_with("direct/") {
                path = format!("/{value}");
                path.as_str()
            } else {
                value.strip_prefix('#').unwrap_or(value)
            };
            conversation_id(fs, Some(name)).map(Some)
        }
    }
}

fn native_command_text(name: &str, words: &[&str]) -> Result<String> {
    let mut text = format!("/{name}");
    if name == "sudo" {
        let target = words
            .first()
            .filter(|word| !word.is_empty() && **word != "/")
            .ok_or_else(|| Error::invalid("sudo requires a server command. See sudo --help"))?;
        text.push_str(" /");
        text.push_str(target.trim_start_matches('/'));
        for word in &words[1..] {
            text.push(' ');
            text.push_str(word);
        }
    } else {
        for word in words {
            text.push(' ');
            text.push_str(word);
        }
    }
    Ok(text)
}

async fn native(
    fs: &ChatFs,
    name: &str,
    conversation: Option<&str>,
    argv: &[String],
) -> Result<String> {
    let (selected, words) = native_arguments(argv)?;
    let scope = native_scope(fs, selected.or(conversation))?;
    let command = native_command_text(name, &words)?;
    if fs.config().read_only && matches!(name, "whoami" | "permissions" | "help" | "man") {
        let key = uuid::Uuid::new_v4().to_string();
        let result = fs
            .inner
            .api
            .execute_command(scope.as_deref(), &command, &key)
            .await?;
        return Ok(format!("{}\n", result.result.trim_end_matches('\n')));
    }
    command_action_text(
        fs,
        scope.as_deref(),
        command,
        format!("native {name}"),
        "OK.\n",
    )
    .await
}

async fn native_help(
    fs: &ChatFs,
    name: &str,
    conversation: Option<&str>,
    argv: &[String],
) -> Result<String> {
    let (selected, words) = native_arguments(argv)?;
    let scope = native_scope(fs, selected.or(conversation))?;
    let commands = fs.inner.api.commands(scope.as_deref()).await?;
    let command = commands
        .iter()
        .find(|command| command.name.trim_start_matches('/') == name)
        .ok_or_else(|| {
            Error::not_found(format!(
                "command `{name}` is not available in the selected scope"
            ))
        })?;
    let (mut usage, mut description, mut children) = (
        &command.usage,
        &command.description,
        command.subcommands.as_slice(),
    );
    let mut depth = 0;
    for word in words
        .into_iter()
        .take_while(|word| !matches!(*word, "--help" | "-h"))
    {
        let Some(child) = children
            .iter()
            .find(|child| child.name == word.trim_start_matches('/'))
        else {
            if name == "sudo" && depth == 0 {
                return Err(Error::invalid(format!(
                    "command `{word}` is not available through sudo"
                )));
            }
            break;
        };
        (usage, description, children) = (&child.usage, &child.description, &child.subcommands);
        depth += 1;
    }
    let usage = if name == "sudo" && depth > 0 {
        format!("sudo {usage}")
    } else {
        usage.trim_start_matches('/').to_owned()
    };
    let mut out = format!("usage: {usage}\n\n{description}\n");
    if name == "sudo" && depth == 0 {
        out.push_str("\nThe leading slash is optional. Run sudo COMMAND --help for details.\n");
    }
    for child in children {
        out.push_str(&format!("  {:<20} {}\n", child.name, child.description));
    }
    out.push_str("\nUse --in CONVERSATION to select a room or direct chat, or --in @global for global scope.\n");
    Ok(out)
}

pub fn encode_stdin(data: &[u8]) -> String {
    BASE64.encode(data)
}

pub fn decode_stdin(text: &str) -> Result<Vec<u8>> {
    BASE64
        .decode(text)
        .map_err(|_| Error::invalid("invalid stdin encoding"))
}

fn reference_id(reference: &str) -> String {
    reference
        .rsplit_once('/')
        .map_or(reference, |(_, id)| id)
        .to_owned()
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn native_options_and_sudo_preserve_scope_and_literal_arguments() {
        let args = ["room", "ls", "--in", "#lobby"].map(String::from);
        let (scope, words) = native_arguments(&args).expect("native arguments");
        assert_eq!(scope, Some("#lobby"));
        assert_eq!(
            native_command_text("sudo", &words).expect("sudo"),
            "/sudo /room ls"
        );
        let args = ["--", "--in", "literal"].map(String::from);
        let (scope, words) = native_arguments(&args).expect("literal arguments");
        assert_eq!(scope, None);
        assert_eq!(words, ["--in", "literal"]);
        assert_eq!(
            native_command_text("sudo", &["/whoami"]).expect("sudo"),
            "/sudo /whoami"
        );
        assert!(native_arguments(&["--in".into()]).is_err());
        assert!(native_arguments(&["--in".into(), "x".into(), "--in".into(), "y".into()]).is_err());
        assert!(native_command_text("sudo", &[]).is_err());
    }

    #[test]
    fn room_reply_separates_the_target_from_inline_or_redirected_text() {
        let args = ["alice/8421", "Looks good"].map(String::from);
        let (reference, words) = room_reply_args(&args).expect("inline reply");
        assert_eq!(reference, "alice/8421");
        assert_eq!(
            parse_send_args(words, true).expect("text").text,
            Some("Looks good")
        );
        let args = ["8421"].map(String::from);
        let (_, words) = room_reply_args(&args).expect("redirected reply");
        assert!(parse_send_args(words, true).expect("stdin").text.is_none());
        assert!(room_reply_args(&[]).is_err());
        assert!(room_reply_args(&["alice/".to_owned()]).is_err());
    }

    #[test]
    fn reply_text_supports_attachments_and_literal_leading_dashes() {
        let args = ["--attach", "report.txt", "--", "--help"].map(String::from);
        assert!(!help_requested(&args));
        let options = parse_send_args(&args, true).expect("reply arguments");
        assert_eq!(options.text, Some("--help"));
        let args = ["--plain-text", "--attach", "report.txt"].map(String::from);
        assert!(parse_send_args(&args, false).is_err());
        assert!(parse_send_args(&args, true).is_err());
        assert!(parse_send_args(&["unquoted".into(), "words".into()], true).is_err());
    }

    #[test]
    fn send_text_is_optional_and_supports_attachments_and_leading_dashes() {
        let args = ["Hello"].map(String::from);
        let options = parse_send_args(&args, false).expect("send text");
        assert_eq!(options.text, Some("Hello"));
        assert!(!options.plain_text);
        let args = ["Hello", "world"].map(String::from);
        assert!(
            parse_send_args(&args, false).is_err(),
            "send must reject two text arguments"
        );
        let args = ["--attach", "one.txt", "--attach", "two.txt"].map(String::from);
        let options = parse_send_args(&args, false).expect("send attachments");
        assert_eq!(
            options.attachments,
            [Path::new("one.txt"), Path::new("two.txt")]
        );
        let args = ["--plain-text", "--", "--help"].map(String::from);
        let options = parse_send_args(&args, false).expect("send literal");
        assert!(options.plain_text);
        assert_eq!(options.text, Some("--help"));
        let args = ["--plain-text", "--attach", "report.txt"].map(String::from);
        assert!(parse_send_args(&args, false).is_err());
        assert!(parse_send_args(&args, true).is_err());
        let args = ["--reply", "alice/ID", "Hello"].map(String::from);
        let options = parse_send_args(&args, false).expect("send reply");
        assert_eq!(options.reply_to.as_deref(), Some("ID"));
        assert_eq!(options.text, Some("Hello"));
        assert!(
            parse_send_args(&[], false)
                .expect("send stdin")
                .text
                .is_none()
        );
    }

    #[test]
    fn upload_accepts_multiple_paths_and_literal_leading_dashes() {
        let args = ["one.txt", "two.txt"].map(String::from);
        assert_eq!(
            upload_paths(&args).expect("upload paths"),
            ["one.txt", "two.txt"]
        );
        let args = ["--", "-literal.txt"].map(String::from);
        assert_eq!(upload_paths(&args).expect("literal"), ["-literal.txt"]);
        assert!(upload_paths(&[]).is_err());
        assert!(upload_paths(&["--bogus".to_owned()]).is_err());
    }

    #[test]
    fn attachment_references_match_the_browser_markdown_shape() {
        let media = |filename: &str, content_type: &str, path: &str| CompletedUpload {
            media_id: "id".to_owned(),
            filename: filename.to_owned(),
            content_type: content_type.to_owned(),
            path: path.to_owned(),
            ..CompletedUpload::default()
        };
        assert_eq!(
            media_markdown(&media("photo.png", "image/png", "/api/media/id/file"), "x"),
            "![photo.png](/api/media/id/file)"
        );
        assert_eq!(
            media_markdown(
                &media("report.pdf", "application/pdf", "/api/media/id/file"),
                "x"
            ),
            "[report.pdf](/api/media/id/file)"
        );
        assert_eq!(
            media_markdown(&media("clip.mp4", "video/mp4", "/api/media/id/file"), "x"),
            "[clip.mp4](/api/media/id/file \"media:video\")"
        );
        assert_eq!(
            media_markdown(&media("page.html", "text/html", "/api/media/id/file"), "x"),
            "[page.html](/api/media/id/file \"media:html\")"
        );
        assert_eq!(
            media_markdown(
                &media("vector.svg", "image/svg+xml", "/api/media/id/file"),
                "x"
            ),
            "[vector.svg](/api/media/id/file \"media:svg\")"
        );
        assert_eq!(
            media_markdown(
                &media("", "image/png", "/api/media/id/file"),
                "fallback.png"
            ),
            "![fallback.png](/api/media/id/file)"
        );
        assert_eq!(
            media_markdown(&media("a[b]\nc", "application/pdf", "/x"), "x"),
            "[a_b__c](/x)"
        );
    }
}
