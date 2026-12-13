//! Web Push transport. Push endpoints are bearer capabilities and are never logged.
use crate::{engine::EngineError, web::App};
use axum::http::{Request, Uri, header};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{
    StreamExt,
    stream::{self, FuturesUnordered},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering::Relaxed},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, mpsc};
use web_push_native::{
    Auth, WebPushBuilder,
    jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair},
    p256::PublicKey,
    vapid::VapidSignature,
};

const TTL: Duration = Duration::from_secs(120);
const VAPID_VALIDITY: Duration = Duration::from_secs(12 * 60 * 60);
const VAPID_REFRESH: Duration = Duration::from_secs(11 * 60 * 60);

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Subscription {
    pub(crate) endpoint: String,
    keys: Keys,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) scope: Option<url::Url>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

impl Subscription {
    pub(crate) fn valid(&self) -> bool {
        self.builder().is_some()
    }

    pub(crate) fn fingerprint(&self) -> String {
        let mut digest = Sha256::new();
        digest.update(self.endpoint.as_bytes());
        digest.update([0]);
        digest.update(self.keys.p256dh.as_bytes());
        digest.update([0]);
        digest.update(self.keys.auth.as_bytes());
        URL_SAFE_NO_PAD.encode(digest.finalize())
    }

    pub(crate) fn valid_scope(&self, origin: Option<&str>) -> bool {
        self.scope.as_ref().is_none_or(|scope| {
            scope.as_str().len() <= 1024
                && (scope.scheme() == "https"
                    || (scope.scheme() == "http"
                        && matches!(scope.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
                && scope.username().is_empty()
                && scope.password().is_none()
                && scope.path().ends_with('/')
                && scope.query().is_none()
                && scope.fragment().is_none()
                && origin.is_some_and(|origin| scope.origin().ascii_serialization() == origin)
        })
    }

    fn builder(&self) -> Option<(Provider, WebPushBuilder)> {
        if self.endpoint.len() > 4096 || self.keys.p256dh.len() != 87 || self.keys.auth.len() != 22
        {
            return None;
        }
        let endpoint = url::Url::parse(&self.endpoint).ok()?;
        let host = endpoint.host_str()?;
        // The server performs an outbound request. Restrict it to supported
        // providers and disable redirects on the HTTP client.
        if endpoint.scheme() != "https"
            || endpoint.port().is_some()
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.fragment().is_some()
        {
            return None;
        }
        let provider = match host {
            "fcm.googleapis.com" => Provider::Fcm,
            "updates.push.services.mozilla.com" => Provider::Mozilla,
            host if host.ends_with(".push.apple.com") => Provider::Apns,
            "jmt17.google.com"
                if endpoint.query().is_none()
                    && endpoint
                        .path()
                        .strip_prefix("/fcm/send/")
                        .is_some_and(|token| !token.is_empty() && !token.contains('/')) =>
            {
                Provider::Fcm
            }
            _ => return None,
        };
        let public_key = URL_SAFE_NO_PAD.decode(&self.keys.p256dh).ok()?;
        let auth: [u8; 16] = URL_SAFE_NO_PAD
            .decode(&self.keys.auth)
            .ok()?
            .try_into()
            .ok()?;
        Some((
            provider,
            WebPushBuilder::new(
                endpoint.as_str().parse().ok()?,
                PublicKey::from_sec1_bytes(&public_key).ok()?,
                Auth::from(auth),
            ),
        ))
    }
}

pub(crate) struct Event {
    pub(crate) conversation: String,
    pub(crate) private: bool,
    pub(crate) id: String,
    pub(crate) author: String,
    pub(crate) author_name: String,
    pub(crate) reply_author: Option<String>,
    pub(crate) text: String,
    pub(crate) rendered: std::sync::OnceLock<Preview>,
    pub(crate) media: std::sync::OnceLock<bool>,
    pub(crate) sequence: u64,
    pub(crate) mentions: BTreeSet<String>,
    pub(crate) mention_all: bool,
    pub(crate) bot_author: bool,
    pub(crate) bot_mention: bool,
    pub(crate) queued: Instant,
}
impl Event {
    pub(crate) fn expired(&self) -> bool {
        self.queued.elapsed() >= TTL
    }

    pub(crate) fn preview(&self) -> &str {
        &self
            .rendered
            .get_or_init(|| render_preview(&self.text))
            .body
    }
}

pub(crate) struct Preview {
    body: String,
    media_id: Option<uuid::Uuid>,
}

fn image_id(target: &str) -> Option<uuid::Uuid> {
    let path = target.split(['?', '#']).next()?;
    let (base, file) = path.rsplit_once("/api/media/")?;
    if !base.split('/').all(|segment| {
        segment
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    }) || (!base.is_empty() && !base.starts_with('/'))
        || target.starts_with("//")
    {
        return None;
    }
    let id = file.strip_suffix("/file")?;
    let parsed = uuid::Uuid::parse_str(id).ok()?;
    (parsed.to_string() == id).then_some(parsed)
}

const PREVIEW_CHARS: usize = 200;
fn render_preview(source: &str) -> Preview {
    let mut media_id = None;
    use pulldown_cmark::{Event as Markdown, Options, Parser, Tag, TagEnd};

    // Notification bodies are plain text on every platform, so render the
    // message down to readable prose instead of showing Markdown syntax.
    let mut text = String::new();
    for event in Parser::new_ext(
        source,
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH,
    ) {
        match event {
            Markdown::Text(value) | Markdown::Code(value) => text.push_str(&value),
            Markdown::SoftBreak => text.push(' '),
            Markdown::HardBreak => text.push('\n'),
            Markdown::Start(Tag::Image { dest_url, .. }) => {
                if media_id.is_none() {
                    media_id = image_id(&dest_url);
                }
                push_space(&mut text);
                text.push('📷');
                text.push(' ');
            }
            Markdown::Start(Tag::Item) => {
                push_space(&mut text);
                text.push('•');
                text.push(' ');
            }
            Markdown::Start(Tag::TableCell) => {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push_str(" · ");
                }
            }
            Markdown::Start(Tag::Paragraph)
            | Markdown::End(TagEnd::Paragraph)
            | Markdown::Start(Tag::Heading { .. })
            | Markdown::End(TagEnd::Heading(_))
            | Markdown::Start(Tag::CodeBlock(_))
            | Markdown::End(TagEnd::CodeBlock) => push_space(&mut text),
            Markdown::Rule => push_space(&mut text),
            _ => {}
        }
    }
    Preview {
        body: truncate_preview(&text),
        media_id,
    }
}

/// Keep one separating space between Markdown blocks.
fn push_space(text: &mut String) {
    if !text.is_empty() && !text.ends_with([' ', '\n']) {
        text.push(' ');
    }
}

/// Collapse whitespace and cut to the preview length without splitting a
/// character.
fn truncate_preview(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len());
    let mut space = false;
    let mut newline = false;
    for character in text.chars() {
        match character {
            '\n' => {
                space = false;
                if !newline && !collapsed.is_empty() {
                    collapsed.push('\n');
                    newline = true;
                }
            }
            _ if character.is_whitespace() => space = true,
            _ => {
                if space && !collapsed.is_empty() && !collapsed.ends_with(['\n', ' ']) {
                    collapsed.push(' ');
                }
                space = false;
                newline = false;
                collapsed.push(character);
            }
        }
    }
    let trimmed = collapsed.trim();
    let mut preview: String = trimmed.chars().take(PREVIEW_CHARS).collect();
    if trimmed.chars().nth(PREVIEW_CHARS).is_some() {
        preview.push('…');
    }
    preview
}

#[derive(Clone)]
pub(crate) struct Runtime {
    pub(crate) public_key: Option<String>,
    live: tokio::sync::broadcast::Sender<Arc<Event>>,
    queue: mpsc::Sender<Arc<Event>>,
    sockets: Arc<Mutex<BTreeMap<String, usize>>>,
    pub(crate) metrics: Arc<Metrics>,
}

#[derive(Default)]
pub(crate) struct Metrics {
    events: EventMetrics,
    pub(crate) recipients: RecipientMetrics,
    providers: ProviderMetrics,
}

enum Provider {
    Fcm,
    Apns,
    Mozilla,
}

#[derive(Default, Serialize)]
struct ProviderMetrics {
    fcm: RequestMetrics,
    apns: RequestMetrics,
    mozilla: RequestMetrics,
}

impl ProviderMetrics {
    fn for_provider(&self, provider: Provider) -> &RequestMetrics {
        match provider {
            Provider::Fcm => &self.fcm,
            Provider::Apns => &self.apns,
            Provider::Mozilla => &self.mozilla,
        }
    }
}

#[derive(Default, Serialize)]
struct EventMetrics {
    queued: AtomicU64,
    queue_full: AtomicU64,
    queue_closed: AtomicU64,
    expired: AtomicU64,
    selection_failed: AtomicU64,
    no_candidates: AtomicU64,
}

#[derive(Default, Serialize)]
pub(crate) struct RecipientMetrics {
    pub(crate) connected: AtomicU64,
    pub(crate) muted: AtomicU64,
    pub(crate) ineligible: AtomicU64,
    pub(crate) session_unavailable: AtomicU64,
    pub(crate) expired: AtomicU64,
    recheck_failed: AtomicU64,
    message_unavailable: AtomicU64,
    invalid_subscription: AtomicU64,
    preparation_failed: AtomicU64,
    cleanup_failed: AtomicU64,
}

#[derive(Default, Serialize)]
struct RequestMetrics {
    attempted: AtomicU64,
    accepted: AtomicU64,
    subscription_gone: AtomicU64,
    rejected: AtomicU64,
    transport_failed: AtomicU64,
}

impl RequestMetrics {
    fn finish(&self, status: Option<u16>) -> bool {
        let (counter, gone) = match status {
            Some(404 | 410) => (&self.subscription_gone, true),
            Some(200..=299) => (&self.accepted, false),
            Some(status) => {
                tracing::warn!(status, "Web Push provider rejected a notification");
                (&self.rejected, false)
            }
            None => {
                tracing::warn!("Web Push provider request failed");
                (&self.transport_failed, false)
            }
        };
        counter.fetch_add(1, Relaxed);
        gone
    }
}

impl Runtime {
    pub(crate) fn new(public_key: Option<String>) -> (Self, mpsc::Receiver<Arc<Event>>) {
        let (queue, events) = mpsc::channel(256);
        (
            Self {
                public_key,
                live: tokio::sync::broadcast::channel(128).0,
                queue,
                sockets: Default::default(),
                metrics: Default::default(),
            },
            events,
        )
    }

    pub(crate) fn enqueue(&self, event: Event) {
        let event = Arc::new(event);
        let _ = self.live.send(event.clone());
        if self.public_key.is_none() {
            return;
        }
        let counter = match self.queue.try_send(event) {
            Ok(()) => &self.metrics.events.queued,
            Err(mpsc::error::TrySendError::Full(_)) => {
                tracing::warn!("Web Push queue full");
                &self.metrics.events.queue_full
            }
            Err(mpsc::error::TrySendError::Closed(_)) => &self.metrics.events.queue_closed,
        };
        counter.fetch_add(1, Relaxed);
    }

    pub(crate) fn stats(&self) -> serde_json::Value {
        serde_json::json!({
            "enabled": self.public_key.is_some(),
            "events": self.metrics.events,
            "recipients": self.metrics.recipients,
            "providers": self.metrics.providers,
        })
    }

    pub(crate) fn subscribe(&self) -> tokio::sync::broadcast::Receiver<Arc<Event>> {
        self.live.subscribe()
    }

    pub(crate) fn open_socket(&self, digest: String) -> Option<Socket> {
        *self.sockets.lock().ok()?.entry(digest.clone()).or_default() += 1;
        Some(Socket {
            sockets: self.sockets.clone(),
            digest,
        })
    }

    pub(crate) fn connected(&self, digest: &str) -> bool {
        self.sockets
            .lock()
            .map_or(true, |sockets| sockets.contains_key(digest))
    }
}

pub(crate) struct Socket {
    sockets: Arc<Mutex<BTreeMap<String, usize>>>,
    digest: String,
}
impl Drop for Socket {
    fn drop(&mut self) {
        if let Ok(mut sockets) = self.sockets.lock()
            && let Some(count) = sockets.get_mut(&self.digest)
        {
            *count -= 1;
            if *count == 0 {
                sockets.remove(&self.digest);
            }
        }
    }
}

pub(crate) struct Sender {
    client: reqwest::Client,
    key: ES256KeyPair,
    subject: String,
    authorization: Mutex<BTreeMap<String, (Instant, header::HeaderValue)>>,
}

impl Sender {
    pub(crate) fn from_environment() -> Result<Option<Self>, Box<dyn std::error::Error>> {
        let private = match std::env::var("CHAT_VAPID_PRIVATE_KEY") {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let key = URL_SAFE_NO_PAD
            .decode(private)
            .ok()
            .filter(|key| key.len() == 32)
            .and_then(|key| ES256KeyPair::from_bytes(&key).ok())
            .ok_or("CHAT_VAPID_PRIVATE_KEY must be a base64url-encoded P-256 private scalar.")?;
        let subject = std::env::var("CHAT_VAPID_SUBJECT")?;
        let contact = url::Url::parse(&subject)?;
        if !(contact.scheme() == "mailto" && contact.path().contains('@')
            || contact.scheme() == "https"
                && contact.host_str().is_some_and(|host| host != "localhost"))
        {
            return Err(
                "CHAT_VAPID_SUBJECT must be a mailto address or a public HTTPS URL.".into(),
            );
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(8))
            .build()?;
        Ok(Some(Self {
            client,
            key,
            subject,
            authorization: Default::default(),
        }))
    }

    pub(crate) fn public_key(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.key.public_key().public_key().to_bytes_uncompressed())
    }

    fn authorization(&self, endpoint: &Uri) -> Option<header::HeaderValue> {
        // Endpoints are HTTPS on the default port, so the host identifies the audience.
        let host = endpoint.host()?;
        let mut cache = self.authorization.lock().ok()?;
        if let Some((created, authorization)) = cache.get(host)
            && created.elapsed() < VAPID_REFRESH
        {
            return Some(authorization.clone());
        }
        cache.retain(|_, (created, _)| created.elapsed() < VAPID_REFRESH);
        if cache.len() >= 64 {
            return None;
        }
        // APNs expects the same token to be reused for at least an hour.
        let signature =
            VapidSignature::sign(endpoint, VAPID_VALIDITY, &self.subject, &self.key).ok()?;
        let mut value = header::HeaderValue::from(signature);
        value.set_sensitive(true);
        cache.insert(host.to_owned(), (Instant::now(), value.clone()));
        Some(value)
    }

    fn request(
        &self,
        builder: WebPushBuilder,
        event: &Event,
        view: String,
        scope: Option<&url::Url>,
        push_session: Option<(&str, bool)>,
    ) -> Option<Request<Vec<u8>>> {
        let remaining = TTL.saturating_sub(event.queued.elapsed());
        if remaining.as_secs() == 0 {
            return None;
        }
        let title = if event.private {
            event.author_name.clone()
        } else {
            format!("{} · #{view}", event.author_name)
        };
        let preview = event.rendered.get_or_init(|| render_preview(&event.text));
        let body = preview.body.as_str();
        let mut payload = serde_json::json!({
            "id": event.id,
            "view": view,
            "title": title,
            "body": body,
        });
        if let Some(id) = preview.media_id {
            payload["media_id"] = id.to_string().into();
        }
        if let Some((session, collect_metrics)) = push_session {
            payload["sync_session"] = session.into();
            if collect_metrics {
                payload["metrics_session"] = session.into();
            }
        }
        if let Some(scope) = scope {
            let mut navigate = scope.clone();
            let hash = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("room", &view)
                .finish();
            navigate.set_fragment(Some(&hash));
            payload["web_push"] = 8030.into();
            payload["notification"] = serde_json::json!({
                "title": title,
                "body": if body.is_empty() { "New message" } else { &body },
                "navigate": navigate.as_str(),
                "tag": format!("commonroom-push:{}", event.id),
            });
        }
        let mut request = builder
            .with_valid_duration(remaining)
            .build(payload.to_string())
            .ok()?;
        let authorization = self.authorization(request.uri())?;
        request
            .headers_mut()
            .insert(header::AUTHORIZATION, authorization);
        Some(request)
    }

    async fn send(
        &self,
        metrics: &Metrics,
        subscription: &Subscription,
        event: &Event,
        view: String,
        push_session: (&str, bool),
    ) -> bool {
        let Some((provider, builder)) = subscription.builder() else {
            metrics
                .recipients
                .invalid_subscription
                .fetch_add(1, Relaxed);
            return true;
        };
        let Some(request) = self.request(
            builder,
            event,
            view,
            subscription.scope.as_ref(),
            Some(push_session),
        ) else {
            metrics.recipients.preparation_failed.fetch_add(1, Relaxed);
            tracing::warn!("Could not prepare a Web Push notification");
            return false;
        };
        let (parts, body) = request.into_parts();
        let requests = metrics.providers.for_provider(provider);
        requests.attempted.fetch_add(1, Relaxed);
        let response = self
            .client
            .request(parts.method, parts.uri.to_string())
            .headers(parts.headers)
            .body(body)
            .send()
            .await;
        requests.finish(response.ok().map(|response| response.status().as_u16()))
    }
}

pub(crate) fn start(
    app: App,
    sender: Sender,
    metrics: Arc<Metrics>,
    mut events: mpsc::Receiver<Arc<Event>>,
) {
    tokio::spawn(async move {
        let permits = Semaphore::new(8);
        let mut active = FuturesUnordered::new();
        loop {
            tokio::select! {
                biased;
                _ = app.wait_for_shutdown() => break,
                Some(()) = active.next(), if !active.is_empty() => {},
                event = events.recv(), if active.len() < 4 => {
                    let Some(event) = event else { break };
                    if event.expired() {
                        metrics.events.expired.fetch_add(1, Relaxed);
                    } else {
                        active.push(dispatch_event(&app, &sender, &metrics, &permits, event));
                    }
                }
            }
        }
    });
}

async fn dispatch_event(
    app: &App,
    sender: &Sender,
    metrics: &Metrics,
    permits: &Semaphore,
    event: Arc<Event>,
) {
    let candidate = event.clone();
    let Ok((sessions, history)) = app
        .inspect_engine(move |engine, _| {
            Ok::<_, EngineError>((
                engine.push_sessions(&candidate),
                engine.history_store().clone(),
            ))
        })
        .await
    else {
        metrics.events.selection_failed.fetch_add(1, Relaxed);
        return;
    };
    if sessions.is_empty() {
        metrics.events.no_candidates.fetch_add(1, Relaxed);
        return;
    }
    stream::iter(sessions)
        .for_each_concurrent(4, |digest| {
            let event = &event;
            let history = &history;
            async move {
                let Ok(_permit) = permits.acquire().await else {
                    return;
                };
                if event.expired() {
                    metrics.recipients.expired.fetch_add(1, Relaxed);
                    return;
                }
                let (subscription, view) = match delivery_target(app, event, &digest).await {
                    Ok(Some(target)) => target,
                    Ok(None) => return,
                    Err(_) => {
                        metrics.recipients.recheck_failed.fetch_add(1, Relaxed);
                        return;
                    }
                };
                if !message_exists(history, event).await {
                    metrics.recipients.message_unavailable.fetch_add(1, Relaxed);
                    return;
                }
                let session = crate::engine::browser_session_id_from_digest(&digest);
                if sender
                    .send(
                        metrics,
                        &subscription,
                        event,
                        view,
                        (&session, app.config.client_metrics_sample_percent() > 0),
                    )
                    .await
                    && let Err(error) =
                        crate::web::notifications::clear_gone(app, digest, subscription).await
                {
                    metrics.recipients.cleanup_failed.fetch_add(1, Relaxed);
                    tracing::warn!(%error, "Could not remove an expired Web Push subscription");
                }
            }
        })
        .await;
}

async fn message_exists(history: &crate::engine::HistoryStore, event: &Event) -> bool {
    history
        .contains_sequence_async(&event.conversation, event.sequence)
        .await
        .unwrap_or(false)
}

async fn delivery_target(
    app: &App,
    event: &Arc<Event>,
    digest: &str,
) -> Result<Option<(Subscription, String)>, EngineError> {
    let event = event.clone();
    let digest = digest.to_owned();
    app.inspect_engine(move |engine, _| Ok::<_, EngineError>(engine.push_delivery(&digest, &event)))
        .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use web_push_native::p256::{SecretKey, elliptic_curve::sec1::ToSec1Point};

    #[tokio::test]
    async fn web_push_metrics_report_provider_outcomes_in_both_formats() {
        let app = crate::web::media::tests::app(
            crate::engine::Engine::open(std::path::Path::new(":memory:")).unwrap(),
        );
        let (runtime, _events) = Runtime::new(Some("test-key".into()));
        for (provider, statuses) in [
            (Provider::Fcm, vec![Some(201), Some(410), Some(403), None]),
            (Provider::Apns, vec![Some(201)]),
            (Provider::Mozilla, vec![Some(202)]),
        ] {
            let requests = runtime.metrics.providers.for_provider(provider);
            for status in statuses {
                requests.attempted.fetch_add(1, Relaxed);
                assert_eq!(requests.finish(status), status == Some(410));
            }
        }
        // The FCM request still in flight counts as attempted.
        runtime
            .metrics
            .providers
            .fcm
            .attempted
            .fetch_add(1, Relaxed);
        app.engine().unwrap().push = Some(runtime);
        let report = crate::system::Command::Metrics.execute(&app).await.unwrap();
        assert!(report.contains("## Web Push"));
        assert!(report.contains("| All providers | 7 | 3 | 3 | 50.00% | 1 | 1 | 1 |"));
        assert!(report.contains("| FCM | 5 | 1 | 3 | 25.00% | 1 | 1 | 1 |"));
        assert!(report.contains("| APNs | 1 | 1 | 0 | 100.00% |"));
        assert!(report.contains("| Mozilla | 1 | 1 | 0 | 100.00% |"));
        let plain = crate::system::Command::MetricsText
            .execute(&app)
            .await
            .unwrap();
        assert!(plain.contains("\nWeb Push\n"));
        assert!(plain.contains("FCM  ·  5  ·  1  ·  3  ·  25.00%"));
    }

    #[tokio::test]
    async fn queued_push_is_dropped_after_retraction() {
        use crate::engine::{Engine, session_digest};

        let app =
            crate::web::media::tests::app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        let (runtime, mut events) = Runtime::new(Some("test-key".into()));
        let digest = session_digest("bob");
        {
            let mut engine = app.engine().unwrap();
            engine.push = Some(runtime);
            engine
                .execute(Some("alice"), None, "/room new lobby")
                .unwrap();
            engine
                .execute(Some("alice"), None, "/room add bob #lobby")
                .unwrap();
        }
        let subscription = Subscription {
            endpoint: "https://web.push.apple.com/test".into(),
            scope: None,
            keys: Keys {
                p256dh: String::new(),
                auth: String::new(),
            },
        };
        let pending = app
            .engine_read()
            .unwrap()
            .prepare_push_subscription(&digest, Some(subscription), None)
            .unwrap();
        let pending = pending.save().await.unwrap();
        {
            let mut engine = app.engine().unwrap();
            engine.publish_sessions(pending).unwrap();
            engine
                .execute(Some("alice"), Some("lobby"), "hello @bob")
                .unwrap();
        }
        let event = events.try_recv().unwrap();
        assert!(
            delivery_target(&app, &event, &digest)
                .await
                .unwrap()
                .is_some()
        );
        app.engine()
            .unwrap()
            .execute(
                Some("alice"),
                Some("lobby"),
                &format!("/retract {}", event.id),
            )
            .unwrap();
        let history = app.engine_read().unwrap().history_store().clone();
        assert!(!message_exists(&history, &event).await);
    }

    #[test]
    fn web_push_request_encrypts_payload_and_reuses_vapid_for_the_same_provider() {
        let sender = Sender {
            client: reqwest::Client::new(),
            key: ES256KeyPair::from_bytes(&[1; 32]).unwrap(),
            subject: "mailto:operator@example.com".into(),
            authorization: Default::default(),
        };
        let private = SecretKey::from_slice(&[2; 32]).unwrap();
        let ua_auth = [3; 16];
        let mut subscription = Subscription {
            endpoint: "https://web.push.apple.com/test".into(),
            scope: None,
            keys: Keys {
                p256dh: URL_SAFE_NO_PAD.encode(private.public_key().to_sec1_point(false)),
                auth: URL_SAFE_NO_PAD.encode(ua_auth),
            },
        };
        let event = Event {
            conversation: "room-id".into(),
            private: false,
            id: "message-id".into(),
            author: "author-id".into(),
            author_name: "author".into(),
            reply_author: None,
            text: format!("Hello there! {}", "🦀".repeat(250)),
            rendered: Default::default(),
            media: Default::default(),
            sequence: 1,
            mentions: BTreeSet::new(),
            mention_all: false,
            bot_author: false,
            bot_mention: false,
            queued: Instant::now(),
        };
        let (provider, builder) = subscription.builder().unwrap();
        assert!(matches!(provider, Provider::Apns));
        let first = sender
            .request(builder, &event, "lobby".into(), None, None)
            .unwrap();
        let auth = first.headers()[header::AUTHORIZATION].clone();
        assert!(
            auth.to_str()
                .unwrap()
                .ends_with(&format!(", k={}", sender.public_key()))
        );
        assert_eq!(first.headers()[header::CONTENT_ENCODING], "aes128gcm");
        let payload: serde_json::Value = serde_json::from_slice(
            &web_push_native::decrypt(first.into_body(), &private, &Auth::from(ua_auth)).unwrap(),
        )
        .unwrap();
        assert_eq!(
            payload,
            serde_json::json!({
                "id": "message-id",
                "view": "lobby",
                "title": "author · #lobby",
                "body": format!("Hello there! {}…", "🦀".repeat(187)),
            })
        );

        subscription.endpoint = "https://web.push.apple.com/another-endpoint".into();
        subscription.scope = Some("https://chat.example/commonroom/".parse().unwrap());
        assert!(subscription.valid_scope(Some("https://chat.example")));
        assert!(!subscription.valid_scope(Some("https://other.example")));
        let media_id = "2b0f3c1a-1234-4abc-9def-0123456789ab";
        let event = Event {
            text: format!("**Hi** ![wave](/commonroom/api/media/{media_id}/file)"),
            rendered: Default::default(),
            ..event
        };
        let same = sender
            .request(
                subscription.builder().unwrap().1,
                &event,
                "@direct:bob".into(),
                subscription.scope.as_ref(),
                Some(("browser-session", true)),
            )
            .unwrap();
        assert_eq!(same.headers()[header::AUTHORIZATION], auth);
        let payload: serde_json::Value = serde_json::from_slice(
            &web_push_native::decrypt(same.into_body(), &private, &Auth::from(ua_auth)).unwrap(),
        )
        .unwrap();
        assert_eq!(payload["media_id"], media_id);
        assert_eq!(payload["body"], "Hi 📷 wave");
        assert_eq!(payload["notification"]["body"], payload["body"]);
        assert_eq!(payload["web_push"], 8030);
        assert_eq!(payload["metrics_session"], "browser-session");
        assert_eq!(payload["sync_session"], "browser-session");
        assert_eq!(payload["view"], "@direct:bob");
        assert_eq!(
            payload["notification"]["navigate"],
            "https://chat.example/commonroom/#room=%40direct%3Abob"
        );
        subscription.endpoint = "https://fcm.googleapis.com/test".into();
        let other = sender
            .request(
                subscription.builder().unwrap().1,
                &event,
                "lobby".into(),
                None,
                None,
            )
            .unwrap();
        assert_ne!(other.headers()[header::AUTHORIZATION], auth);
    }
    #[test]
    fn preview_renders_markdown_as_plain_text() {
        let text = "**build failed** ![log](/chat/api/media/2b0f3c1a-1234-4abc-9def-0123456789ab/file) see [CI](https://ci.test)";
        let preview = render_preview(text).body;
        assert!(preview.contains("build failed"), "{preview}");
        assert!(preview.contains("📷 log"), "{preview}");
        assert!(preview.contains("see CI"), "{preview}");
        assert!(!preview.contains("**"), "{preview}");
        assert!(!preview.contains("!["), "{preview}");
        assert!(!preview.contains("]("), "{preview}");
    }

    #[test]
    fn preview_flattens_blocks_and_truncates() {
        assert_eq!(
            render_preview("# Title\n\n- one\n- two").body,
            "Title • one • two"
        );
        let long = "🦀".repeat(300);
        let preview = render_preview(&long).body;
        assert_eq!(preview.chars().count(), PREVIEW_CHARS + 1);
        assert!(preview.ends_with('…'));
    }

    #[test]
    fn preview_uses_only_parsed_local_images() {
        let id = "2b0f3c1a-1234-4abc-9def-0123456789ab";
        let path = format!("/chat/api/media/{id}/file");
        for message in [
            format!("`![a]({path})`"),
            format!("[a]({path})"),
            format!("![a](https://other.test{path})"),
            format!("![a](//other{path})"),
            format!("![a]({path}/extra)"),
        ] {
            assert!(render_preview(&message).media_id.is_none(), "{message}");
        }
        let preview = render_preview(&format!("![happy][1]\n\n[1]: {path}?v=2"));
        assert_eq!(preview.media_id.unwrap().to_string(), id);
        assert_eq!(preview.body, "📷 happy");
    }
}
