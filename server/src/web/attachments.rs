//! Authorized, cursor-paged attachment shares for a single conversation.
use super::*;
use crate::engine::{AttachmentShare, MediaStore, media::timestamp};
use axum::{
    Extension,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

const CACHE_PAGES: usize = 128;

#[derive(Deserialize)]
pub(super) struct List {
    view: String,
    cursor: Option<String>,
    limit: Option<u8>,
    #[serde(default)]
    kind: Kind,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    #[default]
    All,
    Media,
    Docs,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Media => "media",
            Self::Docs => "docs",
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Cursor {
    sequence: i64,
    media_id: String,
}

impl Cursor {
    fn parse(value: &str) -> Option<Self> {
        if value.len() > 75 {
            return None;
        }
        let decoded = URL_SAFE_NO_PAD.decode(value).ok()?;
        let decoded = std::str::from_utf8(&decoded).ok()?;
        let (sequence, media_id) = decoded.split_once(':')?;
        let sequence = sequence.parse().ok().filter(|sequence| *sequence > 0)?;
        let id = uuid::Uuid::parse_str(media_id).ok()?;
        if id.to_string() != media_id {
            return None;
        }
        Some(Self {
            sequence,
            media_id: media_id.into(),
        })
    }
}

#[derive(PartialEq, Eq)]
struct Key {
    conversation: String,
    cursor: Option<Cursor>,
    limit: u8,
    kind: Kind,
}

#[derive(Serialize)]
struct Page {
    items: Vec<AttachmentShare>,
    next_cursor: Option<String>,
}

#[derive(Clone)]
struct CachedPage {
    revision: u64,
    expires: Option<u64>,
    body: Bytes,
    etag: Option<HeaderValue>,
}

#[derive(Clone, Default)]
pub(super) struct Cache(Arc<Mutex<VecDeque<(Key, CachedPage)>>>);

impl Cache {
    fn get(&self, key: &Key, revision: u64, at: u64) -> Option<CachedPage> {
        let mut pages = self.0.lock().ok()?;
        let index = pages.iter().position(|(cached_key, _)| cached_key == key)?;
        let (key, page) = pages.remove(index)?;
        if page.revision != revision || page.expires.is_some_and(|expires| expires <= at) {
            return None;
        }
        pages.push_front((key, page.clone()));
        Some(page)
    }

    fn insert(&self, key: Key, page: CachedPage) {
        if let Ok(mut pages) = self.0.lock() {
            if pages.len() == CACHE_PAGES {
                pages.pop_back();
            }
            pages.push_front((key, page));
        }
    }
}

fn authorize(
    engine: &Engine,
    config: &Config,
    headers: &HeaderMap,
    view: &str,
) -> Result<(String, String, u64), ApiError> {
    if auth::machine(headers) {
        let context = crate::bots::auth::Context::from_headers(engine, headers)?;
        let target = crate::bots::shared::target(engine, &context, Some(view), None)?;
        return Ok((context.user(engine)?, target.id, target.revision));
    }
    let user = auth::identity(engine, config, headers)
        .ok_or_else(|| error(StatusCode::UNAUTHORIZED, "Invalid or expired credential."))?;
    let (_, id, revision) = engine.conversation(&user, view)?;
    Ok((user, id, revision))
}

async fn fill(
    store: &MediaStore,
    key: &Key,
    revision: u64,
    at: u64,
) -> Result<CachedPage, ApiError> {
    let before = key.cursor.as_ref().map_or((i64::MAX, "~"), |cursor| {
        (cursor.sequence, cursor.media_id.as_str())
    });
    let mut items = store
        .attachment_shares(
            &key.conversation,
            before,
            at,
            i64::from(key.limit) + 1,
            key.kind.as_str(),
        )
        .await?;
    // The lookahead row also determines whether next_cursor is present.
    let expires = items.iter().filter_map(|item| item.expires_at).min();
    let next_cursor = if items.len() > usize::from(key.limit) {
        items.pop();
        items.last().map(|item| {
            URL_SAFE_NO_PAD.encode(format!("{}:{}", item.message_sequence, item.media_id))
        })
    } else {
        None
    };
    let body = serde_json::to_vec(&Page { items, next_cursor }).map_err(|cause| {
        tracing::error!(%cause, "Failed to serialize attachment page");
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Cannot serialize attachment page.",
        )
    })?;
    let etag = revalidation::etag(&body);
    Ok(CachedPage {
        revision,
        expires,
        body: body.into(),
        etag,
    })
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(cache): Extension<Cache>,
    headers: HeaderMap,
    Query(input): Query<List>,
) -> Result<Response, ApiError> {
    security::check_read_origin(&app, &headers)?;
    let limit = input.limit.unwrap_or(30);
    if !(1..=100).contains(&limit) {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Limit must be between 1 and 100.",
        ));
    }
    let cursor = input
        .cursor
        .as_deref()
        .map(|value| {
            Cursor::parse(value)
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "Invalid attachment cursor."))
        })
        .transpose()?;
    let permit = app.io_permit()?;
    admission::spawn_io(permit, async move {
        let headers = Arc::new(headers);
        let view = Arc::new(input.view);
        let (_, conversation, _) = app
            .inspect_engine({
                let (headers, view) = (headers.clone(), view.clone());
                move |engine, config| authorize(engine, config, &headers, &view)
            })
            .await?;
        // Share cold fills with queued requests and fence message commits and
        // publication while the attachment page is read outside the engine.
        let _ordering = app.mutations.conversation(conversation.clone()).await?;
        let (authority, store) = app
            .inspect_engine({
                let (headers, view) = (headers.clone(), view.clone());
                move |engine, config| {
                    Ok::<_, ApiError>((
                        authorize(engine, config, &headers, &view)?,
                        engine.media_store(),
                    ))
                }
            })
            .await?;
        if authority.1 != conversation {
            return Err(error(
                StatusCode::CONFLICT,
                "Conversation changed; retry the request.",
            ));
        }
        let revision = authority.2;
        store.health().await?;
        let key = Key {
            conversation,
            cursor,
            limit,
            kind: input.kind,
        };
        let at = timestamp();
        let (page, filled) = if let Some(page) = cache.get(&key, revision, at) {
            (page, false)
        } else {
            (fill(&store, &key, revision, at).await?, true)
        };
        app.inspect_engine({
            let (headers, view) = (headers.clone(), view.clone());
            move |engine, config| {
                if authorize(engine, config, &headers, &view)? != authority {
                    return Err(error(
                        StatusCode::CONFLICT,
                        "Conversation changed; retry the request.",
                    ));
                }
                Ok(())
            }
        })
        .await?;
        let page = if page.expires.is_some_and(|expiry| expiry <= timestamp()) {
            // Time can advance while SQL or final authorization is in flight.
            // Ask the reader to try again instead of returning an expired row.
            return Err(error(
                StatusCode::CONFLICT,
                "Attachments expired; retry the request.",
            ));
        } else {
            page
        };
        if filled {
            cache.insert(key, page.clone());
        }
        Ok(revalidation::response(
            &headers, page.body, page.etag, false,
        ))
    })
    .await?
}
