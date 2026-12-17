//! Credential selection and session authentication for the HTTP and WebSocket client.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};
use serde_json::Value;
use tokio::sync::{Mutex, Notify, mpsc, watch};
use tokio_util::sync::CancellationToken;

use super::client::ApiClient;
use super::types::{BotCommand, Snapshot, unix_seconds};
use crate::cli::CredentialArgs;
use crate::config::Config;
use crate::error::{Error, Result};

const ISSUER_ENV: &str = "COMMONROOM_ISSUER_TOKEN";
const WORKER_ENV: &str = "COMMONROOM_WORKER_TOKEN";
const MAX_TOKEN_BYTES: u64 = 64 * 1024;
pub(crate) const WORKER_LIFETIME_SECS: u64 = 23 * 60 * 60;
pub(crate) const RENEW_BEFORE_EXPIRY_SECS: u64 = 2 * 60 * 60;

#[derive(Debug, Clone, Default)]
pub(crate) struct CommandCatalogue {
    pub managed: bool,
    pub manual_ready: bool,
    pub default_commands: Vec<BotCommand>,
    pub per_conversation: BTreeMap<String, Vec<BotCommand>>,
}

impl CommandCatalogue {
    pub(crate) fn is_ready(&self) -> bool {
        self.managed || self.manual_ready
    }

    pub(crate) fn clear_commands(&mut self) -> bool {
        if !self.is_ready() {
            return false;
        }
        *self = Self {
            managed: true,
            ..Self::default()
        };
        true
    }

    pub(crate) fn commands_for(&self, conversation_id: &str) -> Vec<BotCommand> {
        self.per_conversation
            .get(conversation_id)
            .cloned()
            .unwrap_or_else(|| self.default_commands.clone())
    }
}

pub(crate) struct BotSession {
    pub revoked: CancellationToken,
    pub rotated: Notify,
    pub expires: watch::Sender<Option<u64>>,
    issuer: Option<HeaderMap>,
    library: bool,
    worker_id: RwLock<Option<String>>,
    pub renew_lock: Mutex<()>,
    pub ws_tx: RwLock<Option<mpsc::Sender<Value>>>,
    pub catalogue: RwLock<CommandCatalogue>,
}

impl BotSession {
    pub(crate) fn new(
        issuer: Option<HeaderMap>,
        library: bool,
        worker_id: Option<String>,
        expires: Option<u64>,
    ) -> Self {
        Self {
            revoked: CancellationToken::new(),
            rotated: Notify::new(),
            expires: watch::Sender::new(expires),
            issuer,
            library,
            worker_id: RwLock::new(worker_id),
            renew_lock: Mutex::new(()),
            ws_tx: RwLock::new(None),
            catalogue: RwLock::new(CommandCatalogue::default()),
        }
    }

    pub(crate) fn has_issuer(&self) -> bool {
        self.issuer.is_some()
    }

    pub(crate) fn issuer_headers(&self) -> Option<HeaderMap> {
        self.issuer.clone()
    }

    pub(crate) fn library(&self) -> bool {
        self.library
    }

    pub(crate) fn worker_id(&self) -> Option<String> {
        self.worker_id
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn set_worker(&self, id: String, expires: u64) {
        *self
            .worker_id
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(id);
        self.expires.send_replace(Some(expires));
    }

    pub(crate) fn observe_snapshot(&self, snapshot: &Snapshot) {
        if let Some(expires) = snapshot.credential.get("expires").and_then(Value::as_u64)
            && *self.expires.borrow() != Some(expires)
        {
            self.expires.send_replace(Some(expires));
        }
    }

    pub(crate) fn require_session(&self) -> Result<()> {
        if self.revoked.is_cancelled() {
            return Err(Error::Authentication);
        }
        if !self.has_issuer()
            && let Some(expires) = *self.expires.borrow()
            && expires <= unix_seconds()
        {
            return Err(Error::Authentication);
        }
        Ok(())
    }

    pub(crate) fn send_ws(&self, frame: Value) -> Result<()> {
        let sender = self
            .ws_tx
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| Error::unavailable("bot websocket is reconnecting"))?;
        sender
            .try_send(frame)
            .map_err(|_| Error::unavailable("bot websocket control queue is full"))
    }
}

pub enum BotCredential {
    Issuer { token: String, clear_workers: bool },
    Worker(String),
}

impl BotCredential {
    pub fn from_args(args: CredentialArgs, clear_workers: bool) -> Result<Option<Self>> {
        let issuer_required = || Error::invalid("--clear-workers requires an issuer token");
        if clear_workers
            && (args.worker_token.is_some()
                || args.worker_token_file.is_some()
                || args.worker_token_fd.is_some())
        {
            return Err(issuer_required());
        }
        let issuer = |token| {
            Ok(Some(Self::Issuer {
                token,
                clear_workers,
            }))
        };
        if let Some(token) = args.issuer_token {
            return issuer(token);
        }
        if let Some(token) = args.worker_token {
            return Ok(Some(Self::Worker(token)));
        }
        if let Some(path) = args.issuer_token_file {
            return issuer(read_file(&path)?);
        }
        if let Some(path) = args.worker_token_file {
            return Ok(Some(Self::Worker(read_file(&path)?)));
        }
        if let Some(fd) = args.issuer_token_fd {
            return issuer(read_fd(fd)?);
        }
        if let Some(fd) = args.worker_token_fd {
            return Ok(Some(Self::Worker(read_fd(fd)?)));
        }

        let read_env = |name| match std::env::var(name) {
            Ok(token) => Ok(Some(token)),
            Err(std::env::VarError::NotPresent) => Ok(None),
            Err(std::env::VarError::NotUnicode(_)) => {
                Err(Error::invalid(format!("{name} must be UTF-8")))
            }
        };
        match (read_env(ISSUER_ENV)?, read_env(WORKER_ENV)?) {
            (Some(token), None) => issuer(token),
            (None, Some(_)) if clear_workers => Err(issuer_required()),
            (None, Some(token)) => Ok(Some(Self::Worker(token))),
            (Some(_), Some(_)) => Err(Error::invalid(format!(
                "set only one of {ISSUER_ENV} and {WORKER_ENV}, or select a credential with a flag"
            ))),
            (None, None) if clear_workers => Err(issuer_required()),
            (None, None) => Ok(None),
        }
    }

    pub async fn connect(self, config: Arc<Config>) -> Result<ApiClient> {
        match self {
            Self::Worker(token) => {
                let mut client = ApiClient::new(config, bot_headers(&token)?)?;
                client.bind_bot(BotSession::new(None, false, None, None));
                Ok(client)
            }
            Self::Issuer {
                token,
                clear_workers,
            } => {
                let library = config.library;
                let issuer_headers = bot_headers(&token)?;
                let mut client = ApiClient::new(config, issuer_headers.clone())?;
                let issued = if clear_workers {
                    let revoked = client
                        .clear_workers(&issuer_headers)
                        .await
                        .map_err(|error| {
                            Error::invalid(format!("could not confirm worker revocation: {error}"))
                        })?;
                    tracing::info!(revoked, "cleared bot worker credentials");
                    issue_worker(&client, &issuer_headers, library, None)
                        .await
                        .map_err(|error| {
                            Error::invalid(format!("cleared {revoked} worker credentials but failed to issue a replacement: {error}"))
                        })?
                } else {
                    issue_worker(&client, &issuer_headers, library, None).await?
                };
                client.set_auth_headers(bot_headers(&issued.token)?);
                client.bind_bot(BotSession::new(
                    Some(issuer_headers),
                    library,
                    Some(issued.id),
                    Some(issued.expires),
                ));
                Ok(client)
            }
        }
    }
}

pub(super) fn bot_headers(token: &str) -> Result<HeaderMap> {
    let token = token.trim();
    if token.is_empty() || token.bytes().any(|byte| !byte.is_ascii_graphic()) {
        return Err(Error::invalid(
            "expected a nonempty bearer token without whitespace",
        ));
    }
    let mut bearer = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| Error::invalid("invalid bearer token header"))?;
    bearer.set_sensitive(true);
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, bearer);
    headers.insert("Bot-Api-Version", HeaderValue::from_static("2"));
    Ok(headers)
}

fn read_file(path: &Path) -> Result<String> {
    let file = std::fs::File::open(path).map_err(|error| {
        Error::invalid(format!(
            "cannot open token file `{}`: {error}",
            path.display()
        ))
    })?;
    read_token(file)
}

fn read_fd(fd: i32) -> Result<String> {
    // Open a separate handle before closing the inherited descriptor.
    #[cfg(target_os = "linux")]
    let directory = "/proc/self/fd";
    #[cfg(target_os = "macos")]
    let directory = "/dev/fd";
    let file = std::fs::File::open(format!("{directory}/{fd}"))
        .map_err(|error| Error::invalid(format!("cannot open token descriptor {fd}: {error}")))?;
    nix::unistd::close(fd)
        .map_err(|error| Error::invalid(format!("cannot close token descriptor {fd}: {error}")))?;
    read_token(file)
}

fn read_token(reader: impl Read) -> Result<String> {
    let mut data = Vec::new();
    reader.take(MAX_TOKEN_BYTES + 1).read_to_end(&mut data)?;
    if data.len() as u64 > MAX_TOKEN_BYTES {
        return Err(Error::invalid("credential exceeds 64 KiB"));
    }
    String::from_utf8(data).map_err(|_| Error::invalid("credential is not UTF-8"))
}

pub(super) async fn issue_worker(
    client: &ApiClient,
    issuer_headers: &HeaderMap,
    library: bool,
    replace: Option<&str>,
) -> Result<super::client::IssuedCredential> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::invalid("system clock is before the Unix epoch"))?;
    let expires = now.as_secs() + WORKER_LIFETIME_SECS;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let label = format!("chatfs-{}", &nonce[..24]);
    let mut operations = vec![
        "read",
        "read_ack",
        "send",
        "react",
        "activity",
        "config",
        "commands",
        "media_upload",
        "profile",
    ];
    if library {
        operations.push("library");
    }

    // Prefer the structured Bot API v2 capabilities endpoint when supported by
    // the server so worker issuance requires one round-trip with no message parsing.
    match client.issuer_capabilities(issuer_headers).await {
        Ok(capabilities) => {
            operations.retain(|op| capabilities.operations.iter().any(|allowed| allowed == op));
            if !operations.contains(&"read") {
                return Err(Error::Forbidden(
                    "bot account lacks read access for ChatFS".to_owned(),
                ));
            }
            if !operations.contains(&"send") {
                operations.retain(|op| *op != "media_upload");
            }
            return issue_with_replace_fallback(
                client,
                issuer_headers,
                &label,
                expires,
                &operations,
                replace,
            )
            .await;
        }
        Err(Error::NotFound(_)) => {
            tracing::debug!(
                "server lacks /api/bot/credentials/capabilities; using fallback negotiation"
            );
        }
        Err(Error::Http { status: 405, .. }) => {
            tracing::debug!("server rejected capabilities method; using fallback negotiation");
        }
        Err(error) => return Err(error),
    }

    loop {
        match issue_with_replace_fallback(
            client,
            issuer_headers,
            &label,
            expires,
            &operations,
            replace,
        )
        .await
        {
            Ok(issued) => return Ok(issued),
            Err(Error::Forbidden(message)) => {
                let Some(operation) = unavailable_operation(&message) else {
                    return Err(Error::Forbidden(message));
                };
                if operation == "read" || !operations.contains(&operation) {
                    return Err(Error::Forbidden(message));
                }
                operations.retain(|candidate| *candidate != operation);
                tracing::debug!(operation, "worker operation unavailable to this account");
            }
            Err(error) => return Err(error),
        }
    }
}

async fn issue_with_replace_fallback(
    client: &ApiClient,
    issuer_headers: &HeaderMap,
    label: &str,
    expires: u64,
    operations: &[&str],
    replace: Option<&str>,
) -> Result<super::client::IssuedCredential> {
    let result = client
        .issue_worker(issuer_headers, label, expires, operations, replace)
        .await;
    let result = match result {
        Err(Error::NotFound(_)) if replace.is_some() => {
            // The previous worker was already revoked or pruned; issue a fresh slot.
            client
                .issue_worker(issuer_headers, label, expires, operations, None)
                .await
        }
        other => other,
    };
    match result {
        Err(Error::Http {
            status: 400,
            code,
            message,
            ..
        }) if code == "invalid_request" && message == "Credential limit or duplicate label." => {
            Err(Error::invalid(
                "issuer could not create a worker: the bot has eight credentials or the label is already in use. Use /bot token ls BOT and /bot token rm BOT ID to free a slot, or mount with an existing worker token. Use --clear-workers with the issuer only if you intend to revoke all workers for this bot",
            ))
        }
        other => other,
    }
}

fn unavailable_operation(message: &str) -> Option<&str> {
    message
        .strip_prefix("Account permissions cannot satisfy worker operation ")?
        .strip_suffix('.')
}
