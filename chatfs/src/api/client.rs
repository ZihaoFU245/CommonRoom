use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use reqwest::header::{CONTENT_RANGE, HeaderMap, RANGE};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use super::types::{
    ApiErrorBody, ApiErrorEnvelope, AttachmentPage, CommandResult, CompletedUpload, Frame, History,
    MediaConfig, MediaInfo, SendResult, Snapshot, UploadAllocation,
};
use crate::config::Config;
use crate::error::Error;

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone)]
pub struct ApiClient {
    config: Arc<Config>,
    http: reqwest::Client,
    upload_http: reqwest::Client,
    pub(super) auth_headers: HeaderMap,
}

#[derive(Debug, serde::Deserialize)]
struct IssuedCredential {
    token: String,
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
            auth_headers,
        })
    }

    fn auth(&self, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        builder.headers(self.auth_headers.clone())
    }

    async fn error_from(&self, response: reqwest::Response) -> Error {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let parsed = serde_json::from_str::<ApiErrorEnvelope>(&text)
            .map(|envelope| envelope.error)
            .or_else(|_| serde_json::from_str::<ApiErrorBody>(&text))
            .ok();
        let detail = parsed.unwrap_or_default();
        let message = if detail.message.trim().is_empty() {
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

    async fn json<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, Error> {
        let response = request
            .send()
            .await
            .map_err(|error| Error::unavailable(format!("request failed: {error}")))?;
        if !response.status().is_success() {
            return Err(self.error_from(response).await);
        }
        let text = response
            .text()
            .await
            .map_err(|error| Error::unavailable(format!("could not read response: {error}")))?;
        serde_json::from_str(&text)
            .map_err(|error| Error::Invalid(format!("invalid server response: {error}")))
    }

    async fn empty(&self, request: reqwest::RequestBuilder) -> Result<(), Error> {
        let response = request
            .send()
            .await
            .map_err(|error| Error::unavailable(format!("request failed: {error}")))?;
        if !response.status().is_success() {
            return Err(self.error_from(response).await);
        }
        Ok(())
    }

    pub(super) async fn clear_workers(&self) -> Result<usize, Error> {
        let response: ClearedCredentials = self
            .json(self.auth(self.http.delete(self.config.api_url("api/bot/credentials"))))
            .await?;
        Ok(response.revoked.len())
    }

    pub(super) async fn issue_worker(
        &self,
        label: &str,
        expires: u64,
        operations: &[&str],
    ) -> Result<String, Error> {
        let body = json!({
            "label": label,
            "expires": expires,
            "conversations": Value::Null,
            "operations": operations,
        });
        let issued: IssuedCredential = self
            .json(
                self.auth(self.http.post(self.config.api_url("api/bot/credentials")))
                    .json(&body),
            )
            .await?;
        Ok(issued.token)
    }
    pub async fn snapshot(&self) -> Result<Snapshot, Error> {
        self.json(self.auth(self.http.get(self.config.api_url("api/me"))))
            .await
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
            query.append_pair("conversation_id", conversation_id);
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
            query.append_pair("conversation_id", conversation_id);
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
            query.append_pair("conversation_id", conversation_id);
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
        let response = self
            .auth(
                self.http
                    .get(self.config.api_url(&format!("api/media/{media_id}/file"))),
            )
            .send()
            .await
            .map_err(|error| Error::unavailable(format!("download failed: {error}")))?;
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
        let body = json!({
            "conversation_id": conversation_id,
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
        let completed: CompletedUpload = self
            .json(self.auth(self.http.post(self.config.api_url(&format!(
                "api/media/uploads/{}/complete",
                allocation.media_id
            )))))
            .await?;
        if completed.media_id.is_empty() && completed.path.is_empty() {
            return Err(Error::Invalid(
                "server returned an incomplete upload result".to_owned(),
            ));
        }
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
            .auth(
                self.http
                    .get(self.config.api_url(&format!("api/media/{media_id}/file"))),
            )
            .header(RANGE, format!("bytes={offset}-{end}"))
            .send()
            .await
            .map_err(|error| Error::unavailable(format!("download failed: {error}")))?;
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

    pub async fn open_socket(&self, resume: Option<&str>) -> Result<Socket, Error> {
        let mut url = self.config.ws_url.clone();
        url.query_pairs_mut().append_pair("delta", "1");
        if let Some(token) = resume {
            url.query_pairs_mut().append_pair("resume", token);
        }
        let mut request = url
            .as_str()
            .into_client_request()
            .map_err(|error| Error::unavailable(format!("websocket request failed: {error}")))?;
        request.headers_mut().extend(self.auth_headers.clone());
        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|error| Error::unavailable(format!("websocket connect failed: {error}")))?;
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
                    let _ = socket
                        .send(tokio_tungstenite::tungstenite::Message::Pong(bytes))
                        .await;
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
