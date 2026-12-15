//! Credential selection and session authentication for the HTTP and WebSocket client.

use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};

use super::client::ApiClient;
use crate::cli::CredentialArgs;
use crate::config::Config;
use crate::error::{Error, Result};

const ISSUER_ENV: &str = "COMMONROOM_ISSUER_TOKEN";
const WORKER_ENV: &str = "COMMONROOM_WORKER_TOKEN";
const MAX_TOKEN_BYTES: u64 = 64 * 1024;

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
            Self::Worker(token) => ApiClient::new(config, bot_headers(&token)?),
            Self::Issuer {
                token,
                clear_workers,
            } => {
                let library = config.library;
                let mut client = ApiClient::new(config, bot_headers(&token)?)?;
                let worker = if clear_workers {
                    let revoked = client.clear_workers().await.map_err(|error| {
                        Error::invalid(format!("could not confirm worker revocation: {error}"))
                    })?;
                    tracing::info!(revoked, "cleared bot worker credentials");
                    issue_worker(&client, library).await.map_err(|error| {
                        Error::invalid(format!("cleared {revoked} worker credentials but failed to issue a replacement: {error}"))
                    })?
                } else {
                    issue_worker(&client, library).await?
                };
                client.auth_headers = bot_headers(&worker)?;
                Ok(client)
            }
        }
    }
}

fn bot_headers(token: &str) -> Result<HeaderMap> {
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

async fn issue_worker(client: &ApiClient, library: bool) -> Result<String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::invalid("system clock is before the Unix epoch"))?;
    let expires = now.as_secs() + 23 * 60 * 60;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let label = format!("chatfs-{}", &nonce[..24]);
    let mut operations = vec![
        "read",
        "send",
        "react",
        "activity",
        "commands",
        "media_upload",
        "profile",
    ];

    if library {
        operations.push("library");
    }
    loop {
        match client.issue_worker(&label, expires, &operations).await {
            Ok(token) => return Ok(token),
            Err(Error::Forbidden(message)) => {
                // Issuance validates optional operations against the account's
                // live grants. Retry only when the server names a missing grant.
                let Some(operation) = unavailable_operation(&message) else {
                    return Err(Error::Forbidden(message));
                };
                if operation == "read" || !operations.contains(&operation) {
                    return Err(Error::Forbidden(message));
                }
                operations.retain(|candidate| *candidate != operation);
                tracing::debug!(operation, "worker operation unavailable to this account");
            }
            Err(Error::Http {
                status: 400,
                code,
                message,
                ..
            }) if code == "invalid_request"
                && message == "Credential limit or duplicate label." =>
            {
                return Err(Error::invalid(
                    "issuer could not create a worker: the bot has eight credentials or the label is already in use. Use /bot token ls BOT and /bot token rm BOT ID to free a slot, or mount with an existing worker token. Use --clear-workers with the issuer only if you intend to revoke all workers for this bot",
                ));
            }
            Err(error) => return Err(error),
        }
    }
}

fn unavailable_operation(message: &str) -> Option<&str> {
    message
        .strip_prefix("Account permissions cannot satisfy worker operation ")?
        .strip_suffix('.')
}
