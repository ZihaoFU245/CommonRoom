use super::*;
use crate::web::media::tests::{app, request};

async fn write(
    app: &App,
    user: &str,
    values: serde_json::Value,
    initialize: bool,
) -> (StatusCode, serde_json::Value) {
    request(
        app,
        user,
        "POST",
        "/api/preferences",
        json!({"values":values,"initialize":initialize}),
    )
    .await
}

#[tokio::test]
async fn preferences_seed_missing_keys_patch_reset_and_private_snapshots() {
    let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    let mut notices = app.changes.subscribe();
    let first = write(
        &app,
        "bob",
        json!({"theme":"dark","name_colors":"true"}),
        true,
    )
    .await;
    assert_eq!(first.0, StatusCode::OK, "{}", first.1);
    let Change::Metadata(notice) = notices.try_recv().unwrap() else {
        panic!("missing metadata notice");
    };
    {
        let engine = app.engine_read().unwrap();
        assert!(notice.targets(engine.account_id("bob").unwrap()));
        assert!(!notice.targets(engine.account_id("alice").unwrap()));
        assert!(engine.snapshot("alice").unwrap().preferences.is_empty());
        assert_eq!(engine.snapshot("bob").unwrap().preferences["theme"], "dark");
    }

    let second = write(&app, "bob", json!({"theme":"light","latex":"true"}), true).await;
    assert_eq!(second.1["values"]["theme"], "dark");
    assert_eq!(second.1["values"]["latex"], "true");
    let patch = write(&app, "bob", json!({"theme":"custom"}), false).await;
    assert_eq!(patch.1["values"]["name_colors"], "true");
    let tuning = write(
        &app,
        "bob",
        json!({"palette.sidebar":"#dce6ef","palette.text_tone":"15","palette.border_strength":"80"}),
        false,
    )
    .await;
    assert_eq!(tuning.0, StatusCode::OK);
    assert_eq!(tuning.1["values"]["palette.sidebar"], "#dce6ef");
    assert_eq!(tuning.1["values"]["palette.text_tone"], "15");
    assert_eq!(tuning.1["values"]["palette.border_strength"], "80");
    let auto = write(&app, "bob", json!({"palette.sidebar":"auto"}), false).await;
    assert_eq!(auto.1["values"]["palette.sidebar"], "auto");
    let reset = write(&app, "bob", json!({"theme":null}), false).await;
    assert!(reset.1["values"].get("theme").is_none());
    let seeded = write(&app, "bob", json!({"theme":"light","latex":"false"}), true).await;
    assert_eq!(seeded.1["values"]["theme"], "light");
    assert_eq!(seeded.1["values"]["latex"], "true");

    // Existing generic metadata storage remains the source of truth.
    assert_eq!(
        app.engine_read().unwrap().data.users["bob"].metadata["@global"]["preferences.theme"],
        "light"
    );
    let repeated = write(&app, "bob", json!({"theme":"dark"}), true).await;
    assert_eq!(repeated.1["values"]["theme"], "light");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preferences_concurrent_login_first_commit_wins_and_invalid_writes_are_atomic() {
    let mut app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    app.io_jobs = Arc::new(tokio::sync::Semaphore::new(8));
    let (a, b) = tokio::join!(
        write(&app, "bob", json!({"theme":"dark","font.chat":"20"}), true),
        write(&app, "bob", json!({"theme":"light","font.chat":"14"}), true),
    );
    assert_eq!(a.0, StatusCode::OK, "{}", a.1);
    assert_eq!(b.0, StatusCode::OK, "{}", b.1);
    assert_eq!(a.1["values"], b.1["values"]);
    let before = app.engine_read().unwrap().data.clone();
    let mut notices = app.changes.subscribe();
    for values in [
        json!({"theme":"blue"}),
        json!({"font.chat":"99"}),
        json!({"unknown":null}),
        json!({"message_preview_height":"255"}),
        json!({"message_preview_height":"1025"}),
        json!({"message_preview_height":"NaN"}),
        json!({"palette.sidebar":"white"}),
        json!({"palette.text_tone":"101"}),
        json!({"palette.border_strength":"-1"}),
        json!({"theme":"light","allow_html":"yes"}),
        json!({"media.user_quota":"1"}),
    ] {
        assert_eq!(
            write(&app, "bob", values, false).await.0,
            StatusCode::BAD_REQUEST
        );
        assert!(app.engine_read().unwrap().data == before);
        assert!(notices.try_recv().is_err());
    }
    assert_eq!(
        write(&app, "expired", json!({"theme":"dark"}), false)
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            "bob",
            "POST",
            "/api/preferences",
            json!({"values":{"theme":"dark"},"user":"alice"})
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
}

#[tokio::test]
async fn preferences_failed_commit_rolls_back_and_does_not_consume_metadata_allowance() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.db");
    let app = app(Engine::open(&path).unwrap());
    for n in 0..32 {
        app.engine()
            .unwrap()
            .execute(None, None, &format!("/user set bob key{n} value @global"))
            .unwrap();
    }
    let saved = write(&app, "bob", json!({"theme":"dark"}), true).await;
    assert_eq!(saved.0, StatusCode::OK, "{}", saved.1);
    let before = app.engine_read().unwrap().data.clone();
    let mut notices = app.changes.subscribe();
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject_preferences BEFORE UPDATE ON entities WHEN OLD.kind='account' BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
    assert_eq!(
        write(&app, "bob", json!({"theme":"light"}), false).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert!(app.engine_read().unwrap().data == before);
    assert!(notices.try_recv().is_err());
    db.execute_batch("DROP TRIGGER reject_preferences;")
        .unwrap();
    drop(db);
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    assert_eq!(reopened.preferences("bob")["theme"], "dark");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preferences_commits_reach_every_connected_device_without_relogin() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
    type Socket = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;
    async fn baseline(socket: &mut Socket, theme: Option<&str>) -> serde_json::Value {
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                match socket.next().await.unwrap().unwrap() {
                    Message::Text(text) => {
                        let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                        if frame["kind"] == "snapshot"
                            && theme.is_none_or(|theme| frame["preferences"]["theme"] == theme)
                        {
                            return frame;
                        }
                    }
                    Message::Ping(bytes) => socket.send(Message::Pong(bytes)).await.unwrap(),
                    _ => {}
                }
            }
        })
        .await
        .unwrap()
    }
    let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    let pin_key = {
        let mut engine = app.engine().unwrap();
        engine.execute(None, None, "/room new pins").unwrap();
        engine.execute(None, None, "/room add bob #pins").unwrap();
        format!("pinned.{}", engine.data.rooms["pins"].id)
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(super::super::http_server::serve(
        listener,
        router(app.clone()),
        app.config.server.clone(),
        app.admission.metrics.clone(),
        {
            let app = app.clone();
            async move {
                let _ = stopped.await;
                app.stopping
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                app.shutdown.notify_waiters();
            }
        },
    ));
    let mut request = format!("ws://{address}/ws").into_client_request().unwrap();
    request
        .headers_mut()
        .insert("origin", "http://localhost:5173".parse().unwrap());
    request
        .headers_mut()
        .insert("cookie", "chat_session=bob".parse().unwrap());
    let (mut first, _) = tokio_tungstenite::connect_async(request.clone())
        .await
        .unwrap();
    let (mut second, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(baseline(&mut first, None).await["preferences"], json!({}));
    assert_eq!(baseline(&mut second, None).await["preferences"], json!({}));
    let updated = write(
        &app,
        "bob",
        json!({"theme":"dark","allow_html":"true","bot_status":"false", (&pin_key): "0"}),
        true,
    )
    .await;
    assert_eq!(updated.0, StatusCode::OK, "{}", updated.1);
    for socket in [&mut first, &mut second] {
        let frame = baseline(socket, Some("dark")).await;
        assert_eq!(frame["bot_status_preference"], true);
        assert_eq!(frame["preferences"]["allow_html"], "true");
        assert_eq!(frame["preferences"]["bot_status"], "false");
        assert_eq!(frame["preferences"][&pin_key], "0");
    }
    assert_eq!(
        write(
            &app,
            "bob",
            json!({"theme":"light", (&pin_key): "false"}),
            false
        )
        .await
        .0,
        StatusCode::OK
    );
    for socket in [&mut first, &mut second] {
        let frame = baseline(socket, Some("light")).await;
        assert_eq!(frame["preferences"][&pin_key], "false");
        assert_eq!(frame["preferences"]["allow_html"], "true");
    }
    first.close(None).await.unwrap();
    second.close(None).await.unwrap();
    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
}

#[tokio::test]
async fn preferences_are_root_only_and_metadata_authority_cannot_change_or_reset_them() {
    let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    assert_eq!(
        write(&app, "bob", json!({"theme":"dark"}), true).await.0,
        StatusCode::OK
    );
    {
        let mut engine = app.engine().unwrap();
        engine.execute(None, None, "/grant alice su").unwrap();
        engine.execute(None, None, "/room new scoped").unwrap();
        engine
            .execute(None, None, "/user set bob label ordinary @global")
            .unwrap();
        let before = engine.data.clone();
        for actor in [Some("alice"), None] {
            for command in [
                "/user set bob preferences.theme light @global",
                "/user set bob preferences.theme light #scoped",
                "/user set @all preferences.theme light @global",
                "/user reset bob preferences.theme @global",
                "/user reset @all preferences.theme @global",
                "/user set bob preferences.theme @unset @global",
            ] {
                assert!(engine.execute(actor, None, command).is_err(), "{command}");
                assert!(engine.data == before);
            }
        }
        engine
            .execute(Some("alice"), None, "/user reset @all @all @global")
            .unwrap();
        assert_eq!(engine.preferences("bob")["theme"], "dark");
        assert!(!engine.data.users["bob"].metadata["@global"].contains_key("label"));
        engine
            .execute(None, None, "/user reset bob @all @global")
            .unwrap();
        assert_eq!(engine.preferences("bob")["theme"], "dark");
        assert_eq!(engine.data.users["bob"].metadata.len(), 1);
    }
    // A caller cannot select a scope or another account on the self-service route.
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            "/api/preferences",
            json!({"values":{"theme":"light"},"scope":"@global","user":"bob"})
        )
        .await
        .0,
        StatusCode::UNPROCESSABLE_ENTITY
    );
    assert_eq!(
        write(&app, "alice", json!({"theme":"light"}), false)
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        app.engine_read().unwrap().preferences("bob")["theme"],
        "dark"
    );
    assert_eq!(
        write(&app, "bob", json!({"theme":null}), false).await.0,
        StatusCode::OK
    );
    assert!(app.engine_read().unwrap().preferences("bob").is_empty());
}

#[tokio::test]
async fn preferences_message_preview_height_can_sync_and_reset() {
    let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    for height in ["256", "640", "1024"] {
        let response = write(&app, "bob", json!({"message_preview_height":height}), false).await;
        assert_eq!(response.0, StatusCode::OK, "{}", response.1);
        assert_eq!(response.1["values"]["message_preview_height"], height);
        assert_eq!(
            app.engine_read()
                .unwrap()
                .snapshot("bob")
                .unwrap()
                .preferences["message_preview_height"],
            height
        );
    }
    let response = write(&app, "bob", json!({"message_preview_height":null}), false).await;
    assert_eq!(response.0, StatusCode::OK);
    assert!(response.1["values"].get("message_preview_height").is_none());
}

#[tokio::test]
async fn pinned_chats_are_private_validated_durable_and_keep_unpin_tombstones() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.db");
    let app = app(Engine::open(&path).unwrap());
    let key = {
        let mut engine = app.engine().unwrap();
        engine.execute(None, None, "/room new pins").unwrap();
        engine.execute(None, None, "/room add bob #pins").unwrap();
        format!("pinned.{}", engine.data.rooms["pins"].id)
    };
    let response = write(&app, "bob", json!({(&key):"0"}), true).await;
    assert_eq!(response.0, StatusCode::OK, "{}", response.1);
    assert_eq!(response.1["values"][&key], "0");
    assert!(
        app.engine_read()
            .unwrap()
            .snapshot("alice")
            .unwrap()
            .preferences
            .is_empty()
    );
    for value in ["true", "-1", "1.5", "9007199254740992"] {
        assert_ne!(
            write(&app, "bob", json!({(&key):value}), false).await.0,
            StatusCode::OK
        );
    }
    let unknown = format!("pinned.{}", uuid::Uuid::new_v4());
    assert_eq!(
        write(&app, "bob", json!({(&unknown):"1"}), false).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        write(&app, "bob", json!({(&key):"false"}), false).await.0,
        StatusCode::OK
    );
    let seeded = write(&app, "bob", json!({(&key):"2"}), true).await;
    assert_eq!(seeded.1["values"][&key], "false");
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    assert_eq!(reopened.preferences("bob")[&key], "false");
}

#[tokio::test]
async fn moving_pins_saves_one_private_order_and_handles_stale_or_tied_ranks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.db");
    let app = app(Engine::open(&path).unwrap());
    let mut ids = {
        let mut engine = app.engine().unwrap();
        let mut ids = Vec::new();
        for name in ["one", "two", "three"] {
            engine
                .execute(None, None, &format!("/room new {name}"))
                .unwrap();
            engine
                .execute(None, None, &format!("/room add bob #{name}"))
                .unwrap();
            ids.push(engine.data.rooms[name].id.clone());
        }
        ids
    };
    ids.sort();
    let (a, b, c) = (&ids[0], &ids[1], &ids[2]);
    let (key_a, key_b, key_c) = (
        format!("pinned.{a}"),
        format!("pinned.{b}"),
        format!("pinned.{c}"),
    );
    let seeded = write(
        &app,
        "bob",
        json!({(&key_a):"7", (&key_b):"7", (&key_c):"8", "theme":"dark"}),
        false,
    )
    .await;
    assert_eq!(seeded.0, StatusCode::OK);
    let move_b = json!({"values":{},"move_pin":{"id":b,"neighbor":a,"direction":"up"}});
    let mut notices = app.changes.subscribe();
    let (code, response) = request(&app, "bob", "POST", "/api/preferences", move_b.clone()).await;
    assert_eq!(code, StatusCode::OK, "{response}");
    let expected = json!({(&key_b):"0", (&key_a):"1", (&key_c):"2", "theme":"dark"});
    assert_eq!(response["values"], expected);
    let Change::Metadata(notice) = notices.try_recv().unwrap() else {
        panic!("missing metadata notice");
    };
    {
        let engine = app.engine_read().unwrap();
        assert!(notice.targets(engine.account_id("bob").unwrap()));
        assert!(!notice.targets(engine.account_id("alice").unwrap()));
        assert_eq!(json!(engine.snapshot("bob").unwrap().preferences), expected);
    }
    let retry = request(&app, "bob", "POST", "/api/preferences", move_b).await;
    assert_eq!(retry.0, StatusCode::OK);
    assert_eq!(retry.1, response);
    assert!(notices.try_recv().is_err());
    let stale = request(
        &app,
        "bob",
        "POST",
        "/api/preferences",
        json!({"values":{},"move_pin":{"id":b,"neighbor":c,"direction":"down"}}),
    )
    .await;
    assert_eq!(stale.0, StatusCode::CONFLICT);
    let moved_down = request(
        &app,
        "bob",
        "POST",
        "/api/preferences",
        json!({"values":{},"move_pin":{"id":a,"neighbor":c,"direction":"down"}}),
    )
    .await;
    assert_eq!(moved_down.0, StatusCode::OK);
    assert_eq!(
        moved_down.1["values"],
        json!({(&key_b):"0", (&key_c):"1", (&key_a):"2", "theme":"dark"})
    );
    assert_eq!(
        write(&app, "bob", json!({(&key_b):"false"}), false).await.0,
        StatusCode::OK
    );
    let unpinned = request(
        &app,
        "bob",
        "POST",
        "/api/preferences",
        json!({"values":{},"move_pin":{"id":c,"neighbor":b,"direction":"up"}}),
    )
    .await;
    assert_eq!(unpinned.0, StatusCode::CONFLICT);
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    assert_eq!(
        json!(reopened.preferences("bob")),
        json!({(&key_b):"false", (&key_c):"1", (&key_a):"2", "theme":"dark"})
    );
}

#[tokio::test]
async fn notification_reset_clears_only_filter_choices() {
    let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    let room = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), None, "/room new lounge")
            .unwrap();
        engine.data.rooms["lounge"].id.clone()
    };
    assert_eq!(
        write(
            &app,
            "alice",
            json!({
                (format!("notification.{room}")): "none",
                (format!("notification_exclude_bots.{room}")): "false",
                "notification.global": "all",
                "notification_default_mentions_me": "false",
                "notification_exclude_bots": "false",
                "notification_exclude_bot_mentions": "false",
                "notifications_muted": "true",
                "theme": "dark"
            }),
            false
        )
        .await
        .0,
        StatusCode::OK
    );
    let (code, response) = request(
        &app,
        "alice",
        "POST",
        "/api/preferences",
        json!({"values":{},"reset_notification_filters":true}),
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        response["values"],
        json!({"notifications_muted":"true","theme":"dark"})
    );
}

#[tokio::test]
async fn contact_pins_create_empty_chats_atomically_including_self_and_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.db");
    let app = app(Engine::open(&path).unwrap());
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject_contact_pin BEFORE UPDATE ON entities WHEN OLD.kind='account' BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
    let input = json!({"values":{},"pin_contact":"alice"});
    let before = app.engine_read().unwrap().data.clone();
    let mut notices = app.changes.subscribe();
    assert_eq!(
        request(&app, "alice", "POST", "/api/preferences", input.clone())
            .await
            .0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert!(app.engine_read().unwrap().data == before);
    assert!(notices.try_recv().is_err());
    db.execute_batch("DROP TRIGGER reject_contact_pin").unwrap();
    for peer in ["alice", "bob"] {
        let (status, body) = request(
            &app,
            "alice",
            "POST",
            "/api/preferences",
            json!({"values":{},"pin_contact":peer}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let engine = app.engine_read().unwrap();
        let snapshot = engine.snapshot("alice").unwrap();
        let id = &snapshot.private_access[&format!("@direct:{peer}")].id;
        assert!(snapshot.preferences.contains_key(&format!("pinned.{id}")));
        assert!(
            engine
                .history("alice", &format!("@direct:{peer}"))
                .unwrap()
                .messages
                .is_empty()
        );
        assert!(engine.snapshot("bob").unwrap().preferences.is_empty());
    }
    let before = app.engine_read().unwrap().data.clone();
    assert_eq!(
        request(&app, "alice", "POST", "/api/preferences", input)
            .await
            .0,
        StatusCode::OK
    );
    assert!(app.engine_read().unwrap().data == before);
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            "/api/preferences",
            json!({"values":{},"pin_contact":"missing"})
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    drop(db);
    drop(app);
    let engine = Engine::open(&path).unwrap();
    let snapshot = engine.snapshot("alice").unwrap();
    assert!(snapshot.private_peers.contains(&"alice".to_owned()));
    assert_eq!(
        snapshot
            .preferences
            .keys()
            .filter(|key| key.starts_with("pinned."))
            .count(),
        2
    );
}
