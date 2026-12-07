//! Room-only cleanup: a short-lived authenticated preview freezes the cutoff and revision.
use super::*;
use crate::engine::EngineError;
use axum::{
    extract::{Path, State},
    http::HeaderMap,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use blake2::{
    Blake2bMac512,
    digest::{KeyInit, Mac},
};
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Input {
    Preview { age: String },
    Clear { preview: String },
}
#[derive(Serialize, Deserialize)]
struct Preview {
    account: String,
    instance: String,
    room: String,
    age: String,
    cutoff: u64,
    stamp: Vec<(String, u64)>,
    messages: usize,
    attachments: usize,
    expires: u64,
}
fn expired() -> ApiError {
    error(
        StatusCode::CONFLICT,
        "Preview is invalid, expired, or the chat changed. Match messages again.",
    )
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn mac() -> Result<Blake2bMac512, ApiError> {
    static KEY: OnceLock<[u8; 32]> = OnceLock::new();
    let key = KEY.get_or_init(|| {
        let mut bytes = [0; 32];
        bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        bytes
    });
    <Blake2bMac512 as KeyInit>::new_from_slice(key).map_err(|_| expired())
}
fn sign(preview: &Preview) -> Result<String, ApiError> {
    let data = serde_json::to_vec(preview).map_err(EngineError::from)?;
    let mut tag = mac()?;
    Mac::update(&mut tag, &data);
    Ok(format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(&data),
        URL_SAFE_NO_PAD.encode(tag.finalize().into_bytes())
    ))
}
fn decode(token: &str) -> Result<Preview, ApiError> {
    if token.len() > 2048 {
        return Err(expired());
    }
    let (data, signature) = token.split_once('.').ok_or_else(expired)?;
    let data = URL_SAFE_NO_PAD.decode(data).map_err(|_| expired())?;
    let signature = URL_SAFE_NO_PAD.decode(signature).map_err(|_| expired())?;
    let mut tag = mac()?;
    Mac::update(&mut tag, &data);
    tag.verify_slice(&signature).map_err(|_| expired())?;
    let preview: Preview = serde_json::from_slice(&data).map_err(|_| expired())?;
    if now() >= preview.expires {
        return Err(expired());
    }
    Ok(preview)
}

pub(super) async fn update(
    State(app): State<App>,
    headers: HeaderMap,
    Path(room): Path<String>,
    Json(input): Json<Input>,
) -> Result<Json<serde_json::Value>, ApiError> {
    security::check_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    admission::spawn_io(permit, async move {
        let (identity, store) = media::native_context(&app, media::Access::Browser(headers)).await?;
        let confirmed = match &input { Input::Clear { preview } => Some(decode(preview)?), _ => None };
        let age = match &input { Input::Preview { age } => age.clone(), Input::Clear { .. } => confirmed.as_ref().ok_or_else(expired)?.age.clone() };
        let (mut plan, stamp, instance) = app.inspect_engine({
            let identity = identity.clone(); let room = room.clone(); let age = age.clone();
            move |engine, _| -> Result<_, ApiError> {
                media::verify_identity(&identity, engine)?;
                let plan = engine.prepare_room_cleanup(&identity.user, &room, &age)?;
                let stamp = engine.cleanup_stamp(&plan)?;
                Ok((plan, stamp, engine.instance.clone()))
            }
        }).await?;
        if let Some(preview) = &confirmed {
            if preview.account != identity.account || preview.instance != instance || preview.room != room || preview.stamp != stamp { return Err(expired()); }
            plan.confirm_room_preview(preview.cutoff, preview.messages, preview.attachments);
        } else {
            plan.count().await?;
        }
        let ordering = app.mutations.conversations(plan.ids()).await?;
        let _audit = if confirmed.is_some() && plan.has_matches() { Some(app.mutations.audit().await?) } else { None };
        let cutoff = plan.cutoff();
        let expires = confirmed.as_ref().map(|preview| preview.expires);
        let (messages, attachments) = plan.totals();
        let pending = app.with_conversation(&ordering, {
            let identity = identity.clone(); let room = room.clone(); let age = age.clone(); let stamp = stamp.clone();
            move |engine| -> Result<_, ApiError> {
                media::verify_identity(&identity, engine)?;
                if expires.is_some_and(|expires| now() >= expires) { return Err(expired()); }
                let current = engine.prepare_room_cleanup(&identity.user, &room, &age)?;
                if engine.cleanup_stamp(&current)? != stamp { return Err(expired()); }
                Ok(engine.prepare_history_cleanup(&identity.user, &plan)?)
            }
        }).await?;
        if confirmed.is_none() {
            let display_cutoff = (age != "-1").then_some(cutoff);
            let preview = sign(&Preview { account: identity.account, instance, room, age, cutoff, stamp, messages, attachments, expires: now().saturating_add(300) })?;
            return Ok(Json(json!({"preview":preview,"cutoff":display_cutoff,"messages":messages,"attachments":attachments})));
        }
        if let Some(pending) = pending {
            let committed = pending.save().await?;
            let changes = app.changes.clone();
            app.with_conversation(&ordering, move |engine| -> Result<_, ApiError> {
                if let Some(change) = Change::command(engine.publish_history(committed)?) { let _ = changes.send(change); }
                media::verify_identity(&identity, engine)
            }).await?;
        } else {
            store.health().await?;
        }
        Ok(Json(json!({"ok":true})))
    }).await?
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::web::media::tests::{app, request};

    #[tokio::test]
    async fn room_cleanup_capability_follows_grants_age_limits_and_superuser_authority() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        {
            let mut engine = app.engine().unwrap();
            engine
                .execute(Some("alice"), None, "/room new target")
                .unwrap();
            engine
                .execute(Some("alice"), None, "/room add bob #target")
                .unwrap();
        }
        for (command, allowed) in [
            ("/grant bob #target x:history.clean", false),
            ("/grant bob #target /clean", false),
            ("/user set bob history.clean_min_age 7d #target", true),
            ("/user set bob history.clean_min_age 0 #target", false),
            ("/user set bob history.clean_min_age -1 #target", true),
            ("/revoke bob #target /clean", false),
            ("/grant bob #target /clean", true),
            ("/revoke bob #target x:history.clean", false),
        ] {
            app.engine().unwrap().execute(None, None, command).unwrap();
            let (status, snapshot) = request(&app, "bob", "GET", "/api/me", json!(null)).await;
            assert_eq!(status, StatusCode::OK, "{snapshot}");
            assert_eq!(
                snapshot["rooms"][0]["can_clean_history"], allowed,
                "{command}"
            );
        }
        app.engine()
            .unwrap()
            .execute(
                None,
                None,
                "/user set alice history.clean_min_age 0 #target",
            )
            .unwrap();
        let (_, disabled) = request(&app, "alice", "GET", "/api/me", json!(null)).await;
        assert_eq!(disabled["rooms"][0]["can_clean_history"], false);
        app.engine()
            .unwrap()
            .execute(None, None, "/grant alice su")
            .unwrap();
        let (_, elevated) = request(&app, "alice", "GET", "/api/me", json!(null)).await;
        assert_eq!(elevated["rooms"][0]["can_clean_history"], true);
    }

    #[tokio::test]
    async fn room_cleanup_requires_preview_rechecks_authority_and_clears_only_the_matched_room() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("chat.db");
        let app = app(Engine::open(&db_path).unwrap());
        let room = {
            let mut engine = app.engine().unwrap();
            for name in ["target", "other"] {
                engine
                    .execute(Some("alice"), None, &format!("/room new {name}"))
                    .unwrap();
                engine
                    .execute(Some("alice"), Some(name), "retained message")
                    .unwrap();
            }
            engine
                .execute(Some("alice"), None, "/room add bob #target")
                .unwrap();
            engine.data.rooms["target"].id.clone()
        };
        let path = format!("/api/rooms/{room}/cleanup");
        let preview = |age| json!({"action":"preview","age":age});
        assert_eq!(
            request(&app, "bob", "POST", &path, preview("-1")).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            request(&app, "alice", "POST", &path, json!({"action":"clear"}))
                .await
                .0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            request(&app, "alice", "POST", &path, preview("7d #other"))
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
        let (status, no_match) = request(&app, "alice", "POST", &path, preview("7d")).await;
        assert_eq!(status, StatusCode::OK, "{no_match}");
        assert_eq!(no_match["messages"], 0);
        let (status, matched) = request(&app, "alice", "POST", &path, preview("-1")).await;
        assert_eq!(status, StatusCode::OK, "{matched}");
        assert_eq!(matched["messages"], 1);
        let token = matched["preview"].as_str().unwrap();
        let clear = json!({"action":"clear","preview":token});
        assert_eq!(
            app.engine_read()
                .unwrap()
                .history("alice", "target")
                .unwrap()
                .messages
                .len(),
            1
        );
        assert_eq!(
            request(&app, "bob", "POST", &path, clear.clone()).await.0,
            StatusCode::FORBIDDEN
        );
        let mut expired_preview = decode(token).unwrap();
        expired_preview.expires = 0;
        assert_eq!(
            request(
                &app,
                "alice",
                "POST",
                &path,
                json!({"action":"clear","preview":sign(&expired_preview).unwrap()})
            )
            .await
            .0,
            StatusCode::CONFLICT
        );
        let mut tampered = token.to_owned();
        tampered.replace_range(..1, if token.starts_with('A') { "B" } else { "A" });
        assert_eq!(
            request(
                &app,
                "alice",
                "POST",
                &path,
                json!({"action":"clear","preview":tampered})
            )
            .await
            .0,
            StatusCode::CONFLICT
        );
        let db = crate::engine::database_test::Connection::open(&db_path).unwrap();
        db.execute_batch("CREATE TRIGGER reject_clear BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
        assert_eq!(
            request(&app, "alice", "POST", &path, clear.clone()).await.0,
            StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(
            app.engine_read()
                .unwrap()
                .history("alice", "target")
                .unwrap()
                .messages
                .len(),
            1
        );
        db.execute_batch("DROP TRIGGER reject_clear").unwrap();
        assert_eq!(
            request(&app, "alice", "POST", &path, clear.clone()).await.0,
            StatusCode::OK
        );
        assert_eq!(
            request(&app, "alice", "POST", &path, clear).await.0,
            StatusCode::CONFLICT
        );
        let engine = app.engine_read().unwrap();
        assert!(
            engine
                .history("alice", "target")
                .unwrap()
                .messages
                .is_empty()
        );
        assert_eq!(engine.history("alice", "other").unwrap().messages.len(), 1);
        assert!(engine.data.rooms.contains_key("target"));
    }

    #[tokio::test]
    async fn room_cleanup_invalidates_changed_history_and_new_age_limits() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        let room = {
            let mut engine = app.engine().unwrap();
            engine
                .execute(Some("alice"), None, "/room new target")
                .unwrap();
            engine
                .execute(Some("alice"), Some("target"), "first")
                .unwrap();
            engine.data.rooms["target"].id.clone()
        };
        let path = format!("/api/rooms/{room}/cleanup");
        let (_, old) = request(
            &app,
            "alice",
            "POST",
            &path,
            json!({"action":"preview","age":"-1"}),
        )
        .await;
        app.engine()
            .unwrap()
            .execute(Some("alice"), Some("target"), "arrived after preview")
            .unwrap();
        assert_eq!(
            request(
                &app,
                "alice",
                "POST",
                &path,
                json!({"action":"clear","preview":old["preview"]})
            )
            .await
            .0,
            StatusCode::CONFLICT
        );
        let (_, matched) = request(
            &app,
            "alice",
            "POST",
            &path,
            json!({"action":"preview","age":"-1"}),
        )
        .await;
        assert_eq!(matched["messages"], 2);
        app.engine()
            .unwrap()
            .execute(
                None,
                None,
                "/user set alice history.clean_min_age 7d #target",
            )
            .unwrap();
        assert_eq!(
            request(
                &app,
                "alice",
                "POST",
                &path,
                json!({"action":"clear","preview":matched["preview"]})
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            app.engine_read()
                .unwrap()
                .history("alice", "target")
                .unwrap()
                .messages
                .len(),
            2
        );
    }
}

#[cfg(test)]
#[tokio::test]
#[allow(clippy::unwrap_used)]
async fn room_cleanup_duration_preserves_newer_messages_and_other_rooms() {
    use crate::web::media::tests::{app, request};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.db");
    let app = app(Engine::open(&path).unwrap());
    let room = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), None, "/room new dated")
            .unwrap();
        engine.execute(Some("alice"), Some("dated"), "old").unwrap();
        engine
            .execute(Some("alice"), Some("dated"), "recent")
            .unwrap();
        engine.data.rooms["dated"].id.clone()
    };
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    db.execute("UPDATE messages SET json=json_set(json,'$.time',?2) WHERE conversation=?1 AND sequence=(SELECT min(sequence) FROM messages WHERE conversation=?1)", crate::engine::database_test::params![room, now()-8*86400]).unwrap();
    let route = format!("/api/rooms/{room}/cleanup");
    let (status, matched) = request(
        &app,
        "alice",
        "POST",
        &route,
        json!({"action":"preview","age":"7d"}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{matched}");
    assert_eq!(matched["messages"], 1);
    let token = matched["preview"].as_str().unwrap();
    assert_eq!(matched["cutoff"], decode(token).unwrap().cutoff);
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            &route,
            json!({"action":"clear","preview":token})
        )
        .await
        .0,
        StatusCode::OK
    );
    let engine = app.engine_read().unwrap();
    let history = engine.history("alice", "dated").unwrap();
    assert_eq!(history.messages.len(), 1);
    assert_eq!(history.messages[0].text, "recent");
}
