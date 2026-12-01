use super::*;
use crate::engine::RoomUpdate;
use axum::extract::{Path, State};
use axum::http::HeaderMap;

pub(super) async fn update(
    State(app): State<App>,
    headers: HeaderMap,
    Path(room): Path<String>,
    Json(update): Json<RoomUpdate>,
) -> Result<Json<serde_json::Value>, ApiError> {
    security::check_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    admission::spawn_io(permit, async move {
        let (identity, store) =
            media::native_context(&app, media::Access::Browser(headers)).await?;
        let ordering = app.mutations.metadata().await?;
        let pending = app
            .with_metadata(&ordering, {
                let identity = identity.clone();
                move |engine| -> Result<_, ApiError> {
                    media::verify_identity(&identity, engine)?;
                    Ok(engine.prepare_room_update(&identity.user, &room, update)?)
                }
            })
            .await?;
        if let Some(pending) = pending {
            let pending = pending.save().await?;
            let changes = app.changes.clone();
            app.with_metadata(&ordering, move |engine| -> Result<_, ApiError> {
                engine.publish_metadata(pending)?;
                let _ = changes.send(Change::Metadata(engine.metadata_change()));
                Ok(())
            })
            .await?;
        } else {
            store.health().await?;
        }
        Ok(Json(json!({"ok":true})))
    })
    .await?
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::web::media::tests::{app, request};

    #[tokio::test]
    async fn room_updates_follow_grants_and_protect_ownership() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        let room = {
            let mut engine = app.engine().unwrap();
            engine
                .execute(Some("alice"), None, "/room new lobby")
                .unwrap();
            engine
                .execute(Some("alice"), None, "/room add bob #lobby")
                .unwrap();
            engine
                .execute(None, None, "/grant bob #lobby x:member.remove")
                .unwrap();
            engine.data.rooms["lobby"].id.clone()
        };
        let path = format!("/api/rooms/{room}");
        let (status, snapshot) = request(&app, "bob", "GET", "/api/me", json!(null)).await;
        assert_eq!(status, StatusCode::OK, "{snapshot}");
        let caps = &snapshot["rooms"][0];
        assert_eq!(caps["id"], room);
        assert_eq!(caps["can_kick_members"], true);
        assert_eq!(caps["can_leave_room"], true);
        assert_eq!(caps["can_add_members"], false);
        assert_eq!(caps["can_rename_room"], false);
        assert_eq!(caps["can_delete_room"], false);
        for update in [
            json!({"action":"delete"}),
            json!({"action":"add", "username":"carol"}),
            json!({"action":"rename", "name":"new-lobby"}),
        ] {
            assert_eq!(
                request(&app, "bob", "POST", &path, update).await.0,
                StatusCode::FORBIDDEN
            );
        }
        assert!(
            !request(
                &app,
                "bob",
                "POST",
                &path,
                json!({"action":"kick", "username":"alice"})
            )
            .await
            .0
            .is_success()
        );
        assert!(
            !request(&app, "alice", "POST", &path, json!({"action":"leave"}))
                .await
                .0
                .is_success()
        );
        for (actor, update) in [
            ("alice", json!({"action":"add", "username":"carol"})),
            ("bob", json!({"action":"kick", "username":"carol"})),
            ("alice", json!({"action":"rename", "name":"new-lobby"})),
            ("bob", json!({"action":"leave"})),
        ] {
            let (status, body) = request(&app, actor, "POST", &path, update).await;
            assert_eq!(status, StatusCode::OK, "{body}");
        }
        let engine = app.engine_read().unwrap();
        let current = &engine.data.rooms["new-lobby"];
        assert_eq!(current.id, room);
        assert_eq!(current.members.iter().collect::<Vec<_>>(), vec!["alice"]);
    }
    #[tokio::test]
    async fn room_delete_removes_history_and_scoped_metadata_and_rechecks_grants() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        let room = {
            let mut engine = app.engine().unwrap();
            engine
                .execute(Some("alice"), None, "/room new disposable")
                .unwrap();
            engine
                .execute(Some("alice"), None, "/room add bob #disposable")
                .unwrap();
            engine
                .execute(Some("alice"), Some("disposable"), "history to delete")
                .unwrap();
            engine
                .execute(None, None, "/user set bob test value #disposable")
                .unwrap();
            engine.data.rooms["disposable"].id.clone()
        };
        let path = format!("/api/rooms/{room}");
        let (_, snapshot) = request(&app, "alice", "GET", "/api/me", json!(null)).await;
        assert_eq!(
            snapshot["rooms"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == room)
                .unwrap()["can_delete_room"],
            true
        );
        assert_eq!(
            request(&app, "bob", "POST", &path, json!({"action":"delete"}))
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        let (status, body) =
            request(&app, "alice", "POST", &path, json!({"action":"delete"})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let engine = app.engine_read().unwrap();
        assert!(!engine.data.rooms.contains_key("disposable"));
        assert!(!engine.data.users["bob"].metadata.contains_key(&room));
        assert!(engine.history("alice", "disposable").is_err());
    }
}
