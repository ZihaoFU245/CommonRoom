use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::header::{CONTENT_RANGE, HeaderMap, RANGE};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::auth::BotSession;
use super::types::{
    ApiErrorBody, ApiErrorEnvelope, AttachmentPage, CommandResult, CompletedUpload,
    CredentialCapabilities, Frame, History, MediaConfig, MediaInfo, MediaQuota, SendResult,
    Snapshot, UploadAllocation,
};
use crate::config::Config;
use crate::error::Error;

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone)]
pub struct ApiClient {
    config: Arc<Config>,
    http: reqwest::Client,
    upload_http: reqwest::Client,
    auth_headers: Arc<RwLock<HeaderMap>>,
    pub(crate) browser: Option<Arc<super::browser::Browser>>,
    pub(crate) bot: Option<Arc<BotSession>>,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct IssuedCredential {
    pub id: String,
    pub token: String,
    pub expires: u64,
}

#[derive(serde::Deserialize)]
struct ClearedCredentials {
    revoked: Vec<String>,
}

#[derive(Debug, serde::Deserialize)]
struct CommandsResponse {
    #[serde(default)]
    commands: Vec<super::types::Command>,
}

impl ApiClient {
    pub(super) fn new(config: Arc<Config>, auth_headers: HeaderMap) -> Result<Self, Error> {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(45))
            .redirect(if auth_headers.contains_key(reqwest::header::ORIGIN) {
                reqwest::redirect::Policy::none()
            } else {
                reqwest::redirect::Policy::default()
            })
            .user_agent(concat!("chatfsd/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| Error::unavailable(format!("HTTP client setup failed: {error}")))?;
        let upload_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(300))
            .user_agent(concat!("chatfsd/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|error| Error::unavailable(format!("HTTP client setup failed: {error}")))?;
        Ok(Self {
            config,
            http,
            upload_http,
            auth_headers: Arc::new(RwLock::new(auth_headers)),
            browser: None,
            bot: None,
        })
    }

    pub(super) fn set_auth_headers(&self, headers: HeaderMap) {
        *self
            .auth_headers
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = headers;
    }

    fn current_auth_headers(&self) -> HeaderMap {
        self.auth_headers
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    pub(crate) fn bind_browser(
        &mut self,
        file: super::session::SessionFile,
        saved: super::session::SavedSession,
    ) {
        self.browser = Some(Arc::new(super::browser::Browser::new(file, saved)));
    }

    pub(super) fn bind_bot(&mut self, session: BotSession) {
        self.bot = Some(Arc::new(session));
    }

    pub fn is_user(&self) -> bool {
        self.browser.is_some()
    }

    pub fn can_renew_bot(&self) -> bool {
        self.bot.as_ref().is_some_and(|bot| bot.has_issuer())
    }

    pub(crate) async fn renew_bot_worker(&self) -> Result<(), Error> {
        let Some(bot) = &self.bot else {
            return Err(Error::Authentication);
        };
        let Some(issuer_headers) = bot.issuer_headers() else {
            bot.revoked.cancel();
            return Err(Error::Authentication);
        };
        let _guard = bot.renew_lock.lock().await;
        let previous = bot.worker_id();
        match super::auth::issue_worker(self, &issuer_headers, bot.library(), previous.as_deref())
            .await
        {
            Ok(issued) => {
                let headers = super::auth::bot_headers(&issued.token)?;
                self.set_auth_headers(headers);
                bot.set_worker(issued.id, issued.expires);
                bot.rotated.notify_waiters();
                tracing::info!(expires = issued.expires, "rotated bot worker credential");
                Ok(())
            }
            Err(error @ (Error::Authentication | Error::Forbidden(_))) => {
                bot.revoked.cancel();
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    pub(crate) async fn revoke_current_worker_best_effort(&self) {
        let Some(bot) = &self.bot else {
            return;
        };
        let (Some(issuer_headers), Some(worker_id)) = (bot.issuer_headers(), bot.worker_id())
        else {
            return;
        };
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            self.revoke_worker(&issuer_headers, &worker_id),
        )
        .await;
        match result {
            Ok(Ok(())) => tracing::info!(worker_id, "revoked ephemeral worker on unmount"),
            Ok(Err(error)) => {
                tracing::debug!(%error, worker_id, "ephemeral worker cleanup skipped")
            }
            Err(_) => tracing::debug!(worker_id, "ephemeral worker cleanup timed out"),
        }
    }

    pub(super) fn endpoint(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.auth(self.http.request(method, self.config.api_url(path)))
    }

    pub(crate) async fn browser_operation(
        &self,
        conversation: &str,
        operation: Value,
        markdown: bool,
    ) -> Result<String, Error> {
        self.browser
            .as_ref()
            .ok_or_else(|| Error::unsupported("browser operation requires a user session"))?
            .submit(
                json!({"operation": operation, "markdown": markdown}),
                Some(conversation),
            )
            .await
    }

    fn history_selector(&self, conversation: &str) -> Result<(&'static str, String), Error> {
        match &self.browser {
            Some(browser) => Ok(("view", browser.view(conversation)?)),
            None => Ok(("conversation_id", conversation.to_owned())),
        }
    }

    fn auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        builder.headers(self.current_auth_headers())
    }

    async fn error_from(&self, response: reqwest::Response) -> Error {
        let status = response.status().as_u16();
        if status == 401 {
            if self
                .current_auth_headers()
                .contains_key(reqwest::header::ORIGIN)
            {
                if let Some(browser) = &self.browser {
                    browser.revoked.cancel();
                }
                return Error::Authentication;
            }
            if let Some(bot) = &self.bot {
                if !bot.has_issuer() {
                    bot.revoked.cancel();
                }
                return Error::Authentication;
            }
            return Error::Authentication;
        }
        let text = response.text().await.unwrap_or_default();
        let browser_message = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|body| body.get("error")?.as_str().map(str::to_owned));
        let parsed = serde_json::from_str::<ApiErrorEnvelope>(&text)
            .map(|envelope| envelope.error)
            .or_else(|_| serde_json::from_str::<ApiErrorBody>(&text))
            .ok();
        let detail = parsed.unwrap_or_default();
        let message = if let Some(message) = browser_message {
            message
        } else if detail.message.trim().is_empty() {
            let text = text.trim();
            if text.is_empty() {
                "server returned an empty error".to_owned()
            } else {
                text.chars().take(500).collect::<String>()
            }
        } else {
            detail.message
        };
        let retryable = detail.retryable || status == 429 || status >= 500;
        if status == 404 {
            return Error::NotFound(message);
        }
        if status == 401 || status == 403 {
            return Error::Forbidden(message);
        }
        if status >= 500 || status == 429 {
            return Error::Unavailable(message);
        }
        Error::Http {
            status,
            code: detail.code,
            message,
            retryable,
        }
    }

    pub(super) async fn request(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, Error> {
        let response = request.send().await.map_err(|error| {
            Error::unavailable(format!("request failed: {}", error.without_url()))
        })?;
        if !response.status().is_success() {
            return Err(self.error_from(response).await);
        }
        Ok(response)
    }

    pub(super) async fn json<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, Error> {
        let response = self.request(request).await?;
        let text = response
            .text()
            .await
            .map_err(|error| Error::unavailable(format!("could not read response: {error}")))?;
        serde_json::from_str(&text)
            .map_err(|error| Error::Invalid(format!("invalid server response: {error}")))
    }

    async fn empty(&self, request: reqwest::RequestBuilder) -> Result<(), Error> {
        let result = self.request(request).await;
        match result {
            Err(Error::Unavailable(_)) if self.is_user() => Err(Error::Uncertain),
            result => result.map(|_| ()),
        }
    }

    pub(super) async fn clear_workers(&self, issuer_headers: &HeaderMap) -> Result<usize, Error> {
        let response: ClearedCredentials = self
            .json(
                self.http
                    .delete(self.config.api_url("api/bot/credentials"))
                    .headers(issuer_headers.clone()),
            )
            .await?;
        Ok(response.revoked.len())
    }

    pub(super) async fn issuer_capabilities(
        &self,
        issuer_headers: &HeaderMap,
    ) -> Result<CredentialCapabilities, Error> {
        self.json(
            self.http
                .get(self.config.api_url("api/bot/credentials/capabilities"))
                .headers(issuer_headers.clone()),
        )
        .await
    }

    pub(super) async fn revoke_worker(
        &self,
        issuer_headers: &HeaderMap,
        id: &str,
    ) -> Result<(), Error> {
        self.empty(
            self.http
                .delete(self.config.api_url(&format!("api/bot/credentials/{id}")))
                .headers(issuer_headers.clone()),
        )
        .await
    }

    pub(super) async fn issue_worker(
        &self,
        issuer_headers: &HeaderMap,
        label: &str,
        expires: u64,
        operations: &[&str],
        replace: Option<&str>,
    ) -> Result<IssuedCredential, Error> {
        let mut body = json!({
            "label": label,
            "expires": expires,
            "conversations": Value::Null,
            "operations": operations,
        });
        if let Some(replace) = replace {
            body["replace"] = json!(replace);
        }
        self.json(
            self.http
                .post(self.config.api_url("api/bot/credentials"))
                .headers(issuer_headers.clone())
                .json(&body),
        )
        .await
    }

    pub async fn message_context(
        &self,
        conversation_id: &str,
        message_id: &str,
    ) -> Result<Value, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/bot/message-context"))?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("conversation_id", conversation_id);
            query.append_pair("message_id", message_id);
        }
        self.json(self.auth(self.http.get(url))).await
    }
    pub async fn snapshot(&self) -> Result<Snapshot, Error> {
        let mut snapshot = self
            .json(self.endpoint(reqwest::Method::GET, "api/me"))
            .await?;
        if let Some(browser) = &self.browser {
            browser.project(&mut snapshot)?;
        }
        Ok(snapshot)
    }

    pub async fn history(
        &self,
        conversation_id: &str,
        limit: u32,
        before: Option<u64>,
        after: Option<u64>,
        around: Option<u64>,
    ) -> Result<History, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/history"))?;
        {
            let mut query = url.query_pairs_mut();
            let (selector, value) = self.history_selector(conversation_id)?;
            query.append_pair(selector, &value);
            query.append_pair("limit", &limit.to_string());
            if let Some(before) = before {
                query.append_pair("before", &before.to_string());
            }
            if let Some(after) = after {
                query.append_pair("after", &after.to_string());
            }
            if let Some(around) = around {
                query.append_pair("around", &around.to_string());
            }
        }
        self.json(self.auth(self.http.get(url))).await
    }

    /// Read an inclusive `[start, end]` sequence window. Either bound may be
    /// omitted; the server caps a page at 100 messages.
    pub async fn history_bounds(
        &self,
        conversation_id: &str,
        limit: u32,
        start: Option<u64>,
        end: Option<u64>,
    ) -> Result<History, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/history"))?;
        {
            let mut query = url.query_pairs_mut();
            let (selector, value) = self.history_selector(conversation_id)?;
            query.append_pair(selector, &value);
            query.append_pair("limit", &limit.to_string());
            if let Some(start) = start {
                query.append_pair("start", &start.to_string());
            }
            if let Some(end) = end {
                query.append_pair("end", &end.to_string());
            }
        }
        self.json(self.auth(self.http.get(url))).await
    }

    pub async fn history_by_message(
        &self,
        conversation_id: &str,
        message_id: &str,
    ) -> Result<History, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/history"))?;
        {
            let mut query = url.query_pairs_mut();
            let (selector, value) = self.history_selector(conversation_id)?;
            query.append_pair(selector, &value);
            query.append_pair("message_id", message_id);
            query.append_pair("limit", "1");
        }
        self.json(self.auth(self.http.get(url))).await
    }

    pub async fn attachments(
        &self,
        view: &str,
        cursor: Option<&str>,
        limit: u8,
    ) -> Result<AttachmentPage, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/media"))?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("view", view);
            query.append_pair("limit", &limit.to_string());
            query.append_pair("kind", "all");
            if let Some(cursor) = cursor {
                query.append_pair("cursor", cursor);
            }
        }
        self.json(self.auth(self.http.get(url))).await
    }

    pub async fn download(&self, media_id: &str) -> Result<Vec<u8>, Error> {
        let response = self.media_response(media_id, None).await?;
        if !response.status().is_success() {
            return Err(self.error_from(response).await);
        }
        response
            .bytes()
            .await
            .map(|bytes| bytes.to_vec())
            .map_err(|error| Error::unavailable(format!("download failed: {error}")))
    }

    pub async fn send_message(
        &self,
        conversation_id: &str,
        text: &str,
        reply_to: Option<&str>,
        markdown: bool,
        key: &str,
    ) -> Result<SendResult, Error> {
        let body = json!({
            "conversation_id": conversation_id,
            "text": text,
            "reply_to": reply_to,
            "markdown": markdown,
        });
        self.json(
            self.auth(self.http.post(self.config.api_url("api/messages")))
                .header("Idempotency-Key", key)
                .json(&body),
        )
        .await
    }

    pub async fn set_reaction(
        &self,
        conversation_id: &str,
        message_id: &str,
        reaction: &str,
        active: bool,
    ) -> Result<(), Error> {
        let body = json!({
            "conversation_id": conversation_id,
            "message_id": message_id,
            "reaction": reaction,
            "active": active,
        });
        let response = self
            .auth(self.http.put(self.config.api_url("api/reactions")))
            .json(&body)
            .send()
            .await
            .map_err(|error| Error::unavailable(format!("request failed: {error}")))?;
        if !response.status().is_success() {
            return Err(self.error_from(response).await);
        }
        Ok(())
    }

    pub async fn mark_read(&self, conversation_id: &str, through: u64) -> Result<(), Error> {
        let (selector, value) = self.history_selector(conversation_id)?;
        let body = json!({
            (selector): value,
            "through": through,
            "acknowledge_shared_unread": true,
        });
        self.empty(
            self.auth(self.http.post(self.config.api_url("api/read")))
                .json(&body),
        )
        .await
    }

    pub async fn set_color(&self, color: Option<&str>, room: Option<&str>) -> Result<(), Error> {
        let body = json!({ "color": color, "room": room });
        self.empty(
            self.auth(self.http.post(self.config.api_url("api/color")))
                .json(&body),
        )
        .await
    }

    pub async fn set_display_name(
        &self,
        value: Option<&str>,
        room: Option<&str>,
    ) -> Result<(), Error> {
        let body = json!({ "value": value, "room": room });
        self.empty(
            self.auth(self.http.post(self.config.api_url("api/displayname")))
                .json(&body),
        )
        .await
    }

    pub async fn commands(
        &self,
        conversation_id: Option<&str>,
    ) -> Result<Vec<super::types::Command>, Error> {
        if let Some(browser) = &self.browser {
            return browser.commands(conversation_id);
        }
        let mut url = url::Url::parse(&self.config.api_url("api/bot/commands"))?;
        if let Some(id) = conversation_id {
            url.query_pairs_mut().append_pair("conversation_id", id);
        }
        let response: CommandsResponse = self
            .json(self.auth(self.http.get(url).timeout(Duration::from_secs(3))))
            .await?;
        Ok(response.commands)
    }

    pub async fn execute_command(
        &self,
        conversation_id: Option<&str>,
        command: &str,
        key: &str,
    ) -> Result<CommandResult, Error> {
        if let Some(browser) = &self.browser {
            let result = browser
                .submit(json!({"text": command, "markdown": true}), conversation_id)
                .await?;
            return Ok(CommandResult {
                result,
                ..CommandResult::default()
            });
        }
        let body = json!({ "conversation_id": conversation_id, "command": command });
        self.json(
            self.auth(self.http.post(self.config.api_url("api/bot/commands")))
                .header("Idempotency-Key", key)
                .json(&body),
        )
        .await
    }

    pub async fn command_receipt(&self, key: &str) -> Result<Value, Error> {
        self.json(
            self.auth(
                self.http.get(
                    self.config
                        .api_url(&format!("api/bot/commands/receipts/{key}")),
                ),
            ),
        )
        .await
    }

    pub async fn media_config(&self) -> Result<MediaConfig, Error> {
        self.json(self.auth(self.http.get(self.config.api_url("api/media/config"))))
            .await
    }

    pub async fn media_quota(&self) -> Result<MediaQuota, Error> {
        let mut url = url::Url::parse(&self.config.api_url("api/library"))?;
        url.query_pairs_mut().append_pair("limit", "1");
        self.json(self.auth(self.http.get(url))).await
    }

    pub async fn media_info(&self, media_id: &str) -> Result<MediaInfo, Error> {
        self.json(
            self.auth(
                self.http
                    .get(self.config.api_url(&format!("api/media/{media_id}/info"))),
            ),
        )
        .await
    }

    /// Stream a local file to a presigned upload URL. The caller has already
    /// checked the size against the server limit.
    pub async fn upload_file(
        &self,
        conversation_id: &str,
        filename: &str,
        path: &Path,
        size: u64,
    ) -> Result<CompletedUpload, Error> {
        let file = tokio::fs::File::open(path).await.map_err(|error| {
            Error::invalid(format!("cannot open `{}`: {error}", path.display()))
        })?;
        let allocation: UploadAllocation = self
            .json(
                self.auth(self.http.post(self.config.api_url("api/media/uploads")))
                    .json(&json!({
                        "conversation_id": conversation_id,
                        "filename": filename,
                        "size": size,
                    })),
            )
            .await?;
        if allocation.media_id.is_empty() || allocation.upload.url.is_empty() {
            return Err(Error::Invalid(
                "server returned an incomplete upload allocation".to_owned(),
            ));
        }
        let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(file));
        let mut put = self.upload_http.request(
            reqwest::Method::from_bytes(allocation.upload.method.as_bytes())
                .unwrap_or(reqwest::Method::PUT),
            &allocation.upload.url,
        );
        for (name, value) in &allocation.upload.headers {
            put = put.header(name, value);
        }
        let sent = put
            .header(reqwest::header::CONTENT_LENGTH, size)
            .body(body)
            .send()
            .await;
        let uploaded = matches!(sent, Ok(ref response) if response.status().is_success());
        if !uploaded {
            let _ = self
                .empty(self.auth(self.http.post(self.config.api_url(&format!(
                    "api/media/uploads/{}/abandon",
                    allocation.media_id
                )))))
                .await;
            return Err(Error::Unavailable(
                "attachment upload did not complete".to_owned(),
            ));
        }
        let mut completed: CompletedUpload = self
            .json(self.auth(self.http.post(self.config.api_url(&format!(
                "api/media/uploads/{}/complete",
                allocation.media_id
            )))))
            .await?;
        completed.path = verified_upload_path(&self.config, &allocation.media_id, &completed)?;
        Ok(completed)
    }

    pub async fn media_range(
        &self,
        media_id: &str,
        offset: u64,
        length: u64,
    ) -> Result<Vec<u8>, Error> {
        let end = offset.saturating_add(length).saturating_sub(1);
        let mut response = self
            .media_response(media_id, Some(format!("bytes={offset}-{end}")))
            .await?;
        let status = response.status();
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            return Ok(Vec::new());
        }
        if !status.is_success() {
            return Err(self.error_from(response).await);
        }
        let mut skip = if status == reqwest::StatusCode::PARTIAL_CONTENT {
            let start = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|header| header.to_str().ok())
                .and_then(|header| header.strip_prefix("bytes "))
                .and_then(|range| range.split_once('-'))
                .and_then(|(start, _)| start.parse().ok());
            if start != Some(offset) {
                return Err(Error::unavailable(
                    "download returned an unexpected content range",
                ));
            }
            0
        } else {
            offset
        };
        let limit = usize::try_from(length).unwrap_or(usize::MAX);
        let mut output = Vec::new();
        while output.len() < limit {
            let Some(chunk) = response
                .chunk()
                .await
                .map_err(|error| Error::unavailable(format!("download failed: {error}")))?
            else {
                break;
            };
            let start = skip.min(chunk.len() as u64);
            skip -= start;
            let data = &chunk[usize::try_from(start).unwrap_or(chunk.len())..];
            output.extend_from_slice(&data[..data.len().min(limit - output.len())]);
        }
        Ok(output)
    }

    async fn media_response(
        &self,
        media_id: &str,
        range: Option<String>,
    ) -> Result<reqwest::Response, Error> {
        let url = self.config.api_url(&format!("api/media/{media_id}/file"));
        let add_range = |request: reqwest::RequestBuilder| match &range {
            Some(range) => request.header(RANGE, range),
            None => request,
        };
        let response = add_range(self.auth(self.http.get(url)))
            .send()
            .await
            .map_err(|error| {
                Error::unavailable(format!("download failed: {}", error.without_url()))
            })?;
        if !response.status().is_redirection() {
            return Ok(response);
        }
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| Error::invalid("media redirect did not include a URL"))?;
        let target = response.url().join(location)?;
        let response = add_range(self.upload_http.get(target))
            .send()
            .await
            .map_err(|error| {
                Error::unavailable(format!("download failed: {}", error.without_url()))
            })?;
        if !response.status().is_success()
            && response.status() != reqwest::StatusCode::RANGE_NOT_SATISFIABLE
        {
            return Err(Error::unavailable(format!(
                "attachment storage returned HTTP {}",
                response.status()
            )));
        }
        Ok(response)
    }

    pub async fn open_socket(&self, resume: Option<&str>) -> Result<Socket, Error> {
        let mut url = self.config.ws_url.clone();
        if self.is_user() {
            url.query_pairs_mut().append_pair("colors", "1");
        } else {
            url.query_pairs_mut().append_pair("delta", "1");
        }
        if let Some(token) = resume {
            url.query_pairs_mut().append_pair("resume", token);
        }
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|error| Error::unavailable(format!("websocket request failed: {error}")))?;
        request.headers_mut().extend(self.current_auth_headers());
        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|error| {
                if matches!(
                    &error,
                    tokio_tungstenite::tungstenite::Error::Http(response)
                        if response.status().as_u16() == 401
                ) {
                    if let Some(browser) = &self.browser {
                        browser.revoked.cancel();
                    } else if let Some(bot) = &self.bot
                        && !bot.has_issuer()
                    {
                        bot.revoked.cancel();
                    }
                    return Error::Authentication;
                }
                Error::unavailable(format!("websocket connect failed: {error}"))
            })?;
        Ok(socket)
    }

    pub async fn receive_frame(&self, socket: &mut Socket) -> Result<Option<Frame>, Error> {
        loop {
            match socket.next().await {
                None => return Ok(None),
                Some(Err(error)) => {
                    return Err(Error::unavailable(format!("websocket closed: {error}")));
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                    let frame: Frame = serde_json::from_str(text.as_str()).map_err(|error| {
                        Error::Invalid(format!("invalid websocket frame: {error}"))
                    })?;
                    return Ok(Some(frame));
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Binary(bytes))) => {
                    let frame: Frame = serde_json::from_slice(&bytes).map_err(|error| {
                        Error::Invalid(format!("invalid websocket frame: {error}"))
                    })?;
                    return Ok(Some(frame));
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Ping(bytes))) => {
                    socket
                        .send(tokio_tungstenite::tungstenite::Message::Pong(bytes))
                        .await
                        .map_err(|error| {
                            Error::unavailable(format!("websocket heartbeat failed: {error}"))
                        })?;
                    return Ok(Some(Frame::Unknown));
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) => {
                    return Ok(None);
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Pong(_)))
                | Some(Ok(tokio_tungstenite::tungstenite::Message::Frame(_))) => {}
            }
        }
    }
}

/// Parse a credential `operations` list without depending on the full
/// credential projection shape.
pub fn credential_operations(value: &Value) -> Option<BTreeMap<String, bool>> {
    let operations = value.get("operations")?;
    let mut result = BTreeMap::new();
    match operations {
        Value::Array(items) => {
            for item in items {
                if let Some(name) = item.as_str() {
                    result.insert(name.to_owned(), true);
                }
            }
        }
        Value::Object(map) => {
            for (name, value) in map {
                result.insert(name.clone(), value.as_bool().unwrap_or(true));
            }
        }
        _ => return None,
    }
    Some(result)
}

fn verified_upload_path(
    config: &Config,
    id: &str,
    media: &CompletedUpload,
) -> Result<String, Error> {
    if uuid::Uuid::parse_str(id).is_err() || media.media_id != id {
        return Err(Error::invalid(
            "upload completion returned an unexpected media ID",
        ));
    }
    let expected = config.api_root.join(&format!("api/media/{id}/file"))?;
    if !media.path.is_empty() && config.api_root.join(&media.path)? != expected {
        return Err(Error::invalid(
            "upload completion returned an unexpected media URL",
        ));
    }
    Ok(expected.path().to_owned())
}

#[test]
fn upload_path_respects_origin_id_and_deployment_prefix() -> Result<(), Error> {
    let config = Config::for_server(Some("https://chat.example/chat/"))?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut media = CompletedUpload {
        media_id: id.clone(),
        ..Default::default()
    };
    let path = format!("/chat/api/media/{id}/file");
    assert_eq!(verified_upload_path(&config, &id, &media)?, path);
    media.path = format!("https://chat.example{path}");
    assert_eq!(verified_upload_path(&config, &id, &media)?, path);
    for invalid in [
        format!("https://other.example{path}"),
        format!("/api/media/{id}/file"),
        path.replace(&id, "wrong"),
    ] {
        media.path = invalid;
        assert!(verified_upload_path(&config, &id, &media).is_err());
    }
    media.path = path;
    media.media_id.clear();
    assert!(verified_upload_path(&config, &id, &media).is_err());
    Ok(())
}
