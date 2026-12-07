use super::*;

#[tokio::test]
#[allow(clippy::unwrap_used)]
async fn live_socket_recovers_a_failed_read_without_another_broadcast_and_closes_on_revocation() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::{Message as ClientMessage, client::IntoClientRequest};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let app = crate::web::media::tests::app(Engine::open(&path).unwrap());
    let id = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), None, "/room new recovery")
            .unwrap();
        engine.data.rooms["recovery"].id.clone()
    };
    let database = crate::engine::database_test::Connection::open(&path).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(super::super::http_server::serve(
        listener,
        super::super::router(app.clone()),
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
        .insert("cookie", "chat_session=alice".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let frame: serde_json::Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert_eq!(frame["kind"], "snapshot");
    {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), Some("recovery"), "after failure")
            .unwrap();
        // Force the next notification to read SQLite rather than a warm page.
        engine
            .history_store()
            .configure_cache(&Default::default())
            .unwrap();
    }
    let original: String = database
        .query_row(
            "SELECT json FROM messages WHERE conversation=?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    // A reversible decode failure exercises the real unavailable path without
    // changing owner-loss or poisoned-lock recovery semantics.
    database
        .execute(
            "UPDATE messages SET json=json_set(json,'$.sequence','invalid') WHERE conversation=?1",
            [&id],
        )
        .unwrap();
    app.changes.send(Change::Conversation(id.clone())).unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let failed =
                app.engine_read().unwrap().history_store().stats().unwrap()["pools"]["operations"]
                    ["history_reads"]["failed"]
                    .as_u64()
                    .unwrap();
            if failed > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    database
        .execute(
            "UPDATE messages SET json=?1 WHERE conversation=?2",
            [&original, &id],
        )
        .unwrap();
    // No change is broadcast after repair. The timer must recover the frame.
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            match socket.next().await.unwrap().unwrap() {
                ClientMessage::Text(text) => {
                    let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                    if frame["kind"] == "snapshot" {
                        assert_eq!(frame["rooms"][0]["messages"][0]["text"], "after failure");
                        break;
                    }
                }
                ClientMessage::Ping(bytes) => {
                    socket.send(ClientMessage::Pong(bytes)).await.unwrap()
                }
                message => assert!(!matches!(message, ClientMessage::Close(_))),
            }
        }
    })
    .await
    .unwrap();
    let account = {
        let mut engine = app.engine().unwrap();
        engine
            .login("alice-revoker".into(), "alice", "hash", None)
            .unwrap();
        engine.active_account_id("alice").unwrap().to_owned()
    };
    let (status, _) = crate::web::media::tests::request(
        &app, "alice-revoker", "POST", "/api/session/devices",
        serde_json::json!({"account_id":account,"device_id":crate::engine::browser_session_id("alice")}),
    ).await;
    assert_eq!(status, StatusCode::OK);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(
                socket.next().await,
                Some(Ok(ClientMessage::Close(_))) | None
            ) {
                break;
            }
        }
    })
    .await
    .unwrap();
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[test]
fn recovery_retains_independent_invalidations_and_retries_without_a_new_change() {
    let mut recovery = Recovery::default();
    recovery.schedule(&[
        Change::Conversation("room".into()),
        Change::BotCommands("room".into()),
        Change::Presence,
    ]);
    for _ in 0..1000 {
        recovery.schedule(&[Change::Conversation("other".into())]);
    }
    assert_eq!(
        recovery.take(),
        Some(vec![
            Change::All,
            Change::BotCommands("room".into()),
            Change::Presence
        ])
    );
    assert_eq!(recovery.take(), None);
    recovery.schedule(&[]);
    assert_eq!(recovery.take(), Some(vec![Change::All]));
    assert!(!retryable(StatusCode::UNAUTHORIZED));
    assert!(!retryable(StatusCode::FORBIDDEN));
    assert!(retryable(StatusCode::CONFLICT));
    assert!(retryable(StatusCode::SERVICE_UNAVAILABLE));
    assert!(retryable(StatusCode::INTERNAL_SERVER_ERROR));
}

#[tokio::test]
#[allow(clippy::unwrap_used)]
async fn socket_resumes_changed_tail_and_falls_back_after_access_change() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let app = crate::web::tests::login_test_app();
    let room = {
        let mut engine = app.engine_api().unwrap();
        let hash = engine.password_hash("alice").unwrap().to_owned();
        engine
            .login("socket-resume".into(), "alice", &hash, None)
            .unwrap();
        engine.execute(None, None, "/room new team").unwrap();
        engine.execute(None, None, "/room add alice #team").unwrap();
        engine
            .execute(
                Some("alice"),
                Some("team"),
                &"before disconnect ".repeat(40),
            )
            .unwrap();
        engine.data.rooms["team"].id.clone()
    };
    let mut headers = HeaderMap::new();
    headers.insert("cookie", "chat_session=socket-resume".parse().unwrap());
    let baseline = snapshots::browser_baseline(&app, &headers, false, None)
        .await
        .unwrap();
    let baseline: serde_json::Value = serde_json::from_str(&baseline.frame).unwrap();
    let checkpoint = baseline["resume"].as_str().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(super::super::http_server::serve(
        listener,
        super::super::router(app.clone()),
        app.config.server.clone(),
        app.admission.metrics.clone(),
        std::future::pending(),
    ));
    let connect = || {
        let mut request = format!("ws://{address}/ws?delta=1&resume={checkpoint}")
            .into_client_request()
            .unwrap();
        request.headers_mut().extend(headers.clone());
        request
            .headers_mut()
            .insert("origin", "http://localhost:5173".parse().unwrap());
        tokio_tungstenite::connect_async(request)
    };

    app.engine_api()
        .unwrap()
        .execute(Some("alice"), Some("team"), "while disconnected")
        .unwrap();
    let (mut socket, _) = connect().await.unwrap();
    let frames = tokio::time::timeout(Duration::from_secs(3), async {
        let mut frames: Vec<serde_json::Value> = Vec::new();
        while let Some(Ok(frame)) = socket.next().await {
            if !frame.is_text() {
                continue;
            }
            let frame: serde_json::Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            let ready = frame["kind"] == "resumed" || frame["kind"] == "snapshot";
            frames.push(frame);
            if ready {
                break;
            }
        }
        frames
    })
    .await
    .unwrap();
    assert_eq!(frames.last().unwrap()["kind"], "resumed");
    assert!(
        frames
            .iter()
            .any(|frame| frame["kind"] == "conversation_delta"
                && frame["upsert"][0]["text"] == "while disconnected")
    );
    app.engine_api()
        .unwrap()
        .execute(Some("alice"), Some("team"), "after resume")
        .unwrap();
    app.changes
        .send(Change::Conversation(room.clone()))
        .unwrap();
    async fn next_delta(
        socket: &mut (
                 impl futures_util::Stream<
            Item = Result<
                tokio_tungstenite::tungstenite::Message,
                tokio_tungstenite::tungstenite::Error,
            >,
        > + Unpin
             ),
    ) -> serde_json::Value {
        tokio::time::timeout(Duration::from_secs(3), async {
            while let Some(Ok(frame)) = socket.next().await {
                if frame.is_text() {
                    let value: serde_json::Value =
                        serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if value["kind"] == "conversation_delta" {
                        return value;
                    }
                }
            }
            serde_json::Value::Null
        })
        .await
        .unwrap()
    }
    let live = next_delta(&mut socket).await;
    assert_eq!(live["upsert"].as_array().unwrap().len(), 1);
    assert_eq!(live["upsert"][0]["text"], "after resume");
    let id = live["upsert"][0]["id"].as_str().unwrap();
    app.engine_api()
        .unwrap()
        .execute(Some("alice"), Some("team"), &format!("/react {id} 👍"))
        .unwrap();
    app.changes
        .send(Change::Conversation(room.clone()))
        .unwrap();
    let reaction = next_delta(&mut socket).await;
    assert_eq!(reaction["base_revision"], live["unread"]["revision"]);
    assert_eq!(reaction["upsert"].as_array().unwrap().len(), 1);
    assert_eq!(reaction["upsert"][0]["reactions"]["👍"], json!(["alice"]));
    app.engine_api()
        .unwrap()
        .execute(Some("alice"), Some("team"), &format!("/edit {id} edited"))
        .unwrap();
    app.changes
        .send(Change::Conversation(room.clone()))
        .unwrap();
    let edit = next_delta(&mut socket).await;
    assert_eq!(edit["upsert"].as_array().unwrap().len(), 1);
    assert_eq!(edit["upsert"][0]["text"], "edited");
    app.engine_api()
        .unwrap()
        .execute(Some("alice"), Some("team"), &format!("/retract {id}"))
        .unwrap();
    app.changes.send(Change::Conversation(room)).unwrap();
    let deletion = next_delta(&mut socket).await;
    assert_eq!(deletion["upsert"], json!([]));
    assert_eq!(deletion["removed"].as_array().unwrap().len(), 1);
    drop(socket);

    app.engine_api()
        .unwrap()
        .execute(None, None, "/room kick alice #team")
        .unwrap();
    let (mut socket, _) = connect().await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let first: serde_json::Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert_eq!(first["kind"], "snapshot");
    assert!(first["rooms"].as_array().unwrap().is_empty());
    server.abort();
}

#[tokio::test]
#[allow(clippy::unwrap_used)]
async fn notification_frames_use_the_server_filter_without_vapid() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let app =
        crate::web::media::tests::app(Engine::open(std::path::Path::new(":memory:")).unwrap());
    {
        let mut engine = app.engine().unwrap();
        engine.push = Some(crate::push::Runtime::new(None).0);
        engine
            .execute(Some("alice"), None, "/room new lobby")
            .unwrap();
        engine
            .execute(Some("alice"), None, "/room add bob #lobby")
            .unwrap();
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(super::super::http_server::serve(
        listener,
        super::super::router(app.clone()),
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
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let snapshot = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(snapshot.to_text().unwrap()).unwrap()["kind"],
        "snapshot"
    );

    {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), Some("lobby"), "ordinary")
            .unwrap();
        engine
            .execute(Some("alice"), Some("lobby"), "hello @bob")
            .unwrap();
    }
    let notice = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if let tokio_tungstenite::tungstenite::Message::Text(text) = frame {
                let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                if value["kind"] == "notification" {
                    break value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(notice["view"], "lobby");
    assert_eq!(notice["body"], "hello @bob");
    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
}
