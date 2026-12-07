use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, header},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tower::ServiceExt;

pub(crate) fn app(mut engine: Engine) -> App {
    for (user, admin) in [("alice", true), ("bob", false), ("carol", false)] {
        engine.provision(user, "hash".into(), admin, false).unwrap();
        engine.login(user.into(), user, "hash", None).unwrap();
    }
    App {
        engine: Arc::new(RwLock::new(engine)),
        media: None,
        changes: broadcast::channel(16).0,
        config: Arc::new(Config::default()),
        attempts: Default::default(),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(1)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    }
}
pub(in crate::web) async fn request(
    app: &App,
    user: &str,
    method: &str,
    path: &str,
    input: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    let response = router(app.clone())
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .header(header::COOKIE, format!("chat_session={user}"))
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(input.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}
pub(crate) async fn storage_server()
-> (Arc<crate::media::MediaStorage>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage =
        crate::media::tests::test_storage(&format!("http://{}", listener.local_addr().unwrap()));
    let server = tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            loop {
                let mut chunk = [0; 4096];
                let size = socket.read(&mut chunk).await.unwrap();
                if size == 0 {
                    break;
                }
                bytes.extend_from_slice(&chunk[..size]);
                if bytes.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                    break;
                }
            }
            let request = String::from_utf8_lossy(&bytes).to_ascii_lowercase();
            let response = if request.starts_with("head ") {
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    if request.contains(".availability") {
                        0
                    } else {
                        8
                    }
                )
                .into_bytes()
            } else if request.starts_with("put ") {
                let body = "<CopyObjectResult><ETag>test</ETag></CopyObjectResult>";
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .into_bytes()
            } else if request.starts_with("get ") {
                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 8\r\nContent-Range: bytes 0-7/8\r\nConnection: close\r\n\r\n\x89PNG\r\n\x1a\n".to_vec()
            } else if request.starts_with("post ") {
                // Exercise the provider's batch-delete fallback too.
                b"HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_vec()
            } else {
                assert!(request.starts_with("delete "));
                b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    .to_vec()
            };
            socket.write_all(&response).await.unwrap();
        }
    });
    (storage, server)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_cancelled_completions_keep_object_lock_until_commit() {
    let fixture = crate::engine::database_test::PostgresFixture::new();
    let mut app = app(Engine::open_postgres(&fixture.url).unwrap());
    app.io_jobs = Arc::new(tokio::sync::Semaphore::new(64));
    let (storage, server) = storage_server().await;
    app.media = Some(storage.clone());
    let store = app.engine_read().unwrap().media_store();
    let blocker = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    let inspect = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    for avatar in [false, true] {
        let (base, input) = if avatar {
            ("/api/avatars/uploads", json!({"size":8}))
        } else {
            (
                "/api/media/uploads",
                json!({"conversation_id":"@direct:bob","filename":"photo.png","size":8}),
            )
        };
        let reserved = request(&app, "alice", "POST", base, input).await;
        assert_eq!(reserved.0, StatusCode::OK, "{}", reserved.1);
        let id = reserved.1["media_id"].as_str().unwrap().to_owned();
        let hold = blocker.unchecked_transaction().unwrap();
        hold.query_row(
            "SELECT id FROM media WHERE id=$1 FOR UPDATE",
            [&id],
            |row| row.get::<_, String>(0),
        )
        .unwrap();
        let path = format!("{base}/{id}/complete");
        let completing = tokio::spawn({
            let app = app.clone();
            let path = path.clone();
            async move { request(&app, "alice", "POST", &path, json!(null)).await }
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            let waiting: bool = inspect.query_row("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE media SET ready=1%')", [], |row| row.get(0)).unwrap();
            if waiting {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "completion did not reach the media lock"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(app.engine.try_read().is_ok());
        completing.abort();
        assert!(completing.await.unwrap_err().is_cancelled());
        assert!(!store.load(&id).await.unwrap().0.ready);
        assert!(
            storage.lock_media(&id).is_err(),
            "cancelled HTTP released accepted completion's object lock"
        );
        let retry = request(&app, "alice", "POST", &path, json!(null)).await;
        assert_eq!(retry.0, StatusCode::SERVICE_UNAVAILABLE, "{}", retry.1);
        hold.rollback().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                if store.load(&id).await.unwrap().0.ready && storage.lock_media(&id).is_ok() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        let retry = request(&app, "alice", "POST", &path, json!(null)).await;
        assert_eq!(retry.0, StatusCode::OK, "{}", retry.1);
        if avatar {
            assert_eq!(
                app.engine_read().unwrap().data.users["alice"].metadata["@global"]["avatar"],
                crate::engine::avatars::avatar_path(&id)
            );
        }
    }
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}
async fn contract(mut app: App, db: crate::engine::database_test::Connection, postgres: bool) {
    let (storage, server) = storage_server().await;
    app.media = Some(storage);
    let mut changes = app.changes.subscribe();
    let bad = request(&app, "alice", "POST", "/api/media/uploads", json!({"conversation_id":"@direct:bob","filename":"bad","size":8,"hints":{"unknown":"bad"}})).await;
    assert_eq!(bad.0, StatusCode::BAD_REQUEST);
    assert!(app.engine_read().unwrap().data.private.is_empty());
    let reserved = request(
        &app,
        "alice",
        "POST",
        "/api/media/uploads",
        json!({"conversation_id":"@direct:bob","filename":"photo.png","size":8}),
    )
    .await;
    assert_eq!(reserved.0, StatusCode::OK, "{}", reserved.1);
    let id = reserved.1["media_id"].as_str().unwrap();
    assert_eq!(app.engine_read().unwrap().data.private.len(), 1);
    assert!(changes.try_recv().is_err(), "reservation must stay silent");
    assert_eq!(
        request(
            &app,
            "bob",
            "POST",
            &format!("/api/media/uploads/{id}/complete"),
            json!(null)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let completed = request(
        &app,
        "alice",
        "POST",
        &format!("/api/media/uploads/{id}/complete"),
        json!(null),
    )
    .await;
    assert_eq!(completed.0, StatusCode::OK, "{}", completed.1);
    let store = app.engine_read().unwrap().media_store();
    let (media, attached) = store.load(id).await.unwrap();
    assert!(media.ready && !attached);
    assert!(media.expires.is_some());
    assert_eq!(media.content_type, "image/png");
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, "chat_session=alice".parse().unwrap());
    crate::web::commands::execute_input(
        &app,
        &headers,
        "alice",
        &crate::web::commands::Input {
            id: 1,
            room: None,
            text: format!("/tell bob ![photo](/api/media/{id}/file)"),
            markdown: true,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        request(
            &app,
            "bob",
            "GET",
            &format!("/api/media/{id}/file"),
            json!(null)
        )
        .await
        .0,
        StatusCode::TEMPORARY_REDIRECT
    );
    // Read resolution shares one admission job even with duplicate IDs, and
    // returns independent outcomes without revealing hidden media.
    let absent = uuid::Uuid::new_v4().to_string();
    let batch = json!({"items":[
        {"kind":"media","id":id,"link":true},
        {"kind":"media","id":id,"download":true,"link":true},
        {"kind":"media","id":absent},
        {"kind":"avatars","id":id}
    ]});
    let route = "/api/media/resolve";
    let resolved = request(&app, "bob", "POST", route, batch.clone()).await;
    assert_eq!(resolved.0, StatusCode::OK, "{}", resolved.1);
    let items = resolved.1["items"].as_array().unwrap();
    assert_eq!(items.len(), 4);
    assert_eq!(items[0]["status"], 200);
    assert_eq!(items[0]["lease_seconds"], 900);
    assert_eq!(items[0]["info"]["content_type"], "image/png");
    assert!(
        items[0]["link"]["url"]
            .as_str()
            .unwrap()
            .contains("X-Amz-Signature")
    );
    assert_eq!(items[0]["link"]["expires_in"], 60);
    assert_eq!(items[1]["status"], 200);
    assert_eq!(items[2]["status"], 404);
    assert_eq!(items[3]["status"], 404);
    let denied = request(&app, "carol", "POST", route, batch).await;
    assert!(
        denied.1["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["status"] == 404)
    );
    Arc::make_mut(&mut app.config)
        .media
        .authorization_lease_seconds = 17;
    let custom = request(
        &app,
        "bob",
        "POST",
        "/api/media/resolve",
        json!({"items":[{"kind":"media","id":id}]}),
    )
    .await;
    assert_eq!(custom.1["items"][0]["lease_seconds"], 17);
    assert!(custom.1["items"][0].get("link").is_none());
    Arc::make_mut(&mut app.config)
        .media
        .authorization_lease_seconds = 900;
    let session_expiry = {
        let mut engine = app.engine().unwrap();
        let session = engine
            .data
            .sessions
            .values_mut()
            .find(|session| session.username == "bob")
            .unwrap();
        let original = session.expires;
        session.expires = crate::engine::media::timestamp() + 10;
        original
    };
    let capped = request(
        &app,
        "bob",
        "POST",
        "/api/media/resolve",
        json!({"items":[{"kind":"media","id":id}]}),
    )
    .await;
    let lease = capped.1["items"][0]["lease_seconds"].as_u64().unwrap();
    assert!((1..=10).contains(&lease));
    app.engine()
        .unwrap()
        .data
        .sessions
        .values_mut()
        .find(|session| session.username == "bob")
        .unwrap()
        .expires = session_expiry;
    let expiry = crate::engine::media::timestamp() + 9;
    db.execute(
        if postgres {
            "UPDATE media SET expires=$2 WHERE id=$1"
        } else {
            "UPDATE media SET expires=?2 WHERE id=?1"
        },
        crate::engine::database_test::params![id, expiry],
    )
    .unwrap();
    let capped = request(
        &app,
        "bob",
        "POST",
        "/api/media/resolve",
        json!({"items":[{"kind":"media","id":id,"link":true}]}),
    )
    .await;
    let item = &capped.1["items"][0];
    assert!((1..=9).contains(&item["lease_seconds"].as_u64().unwrap()));
    assert!((1..=9).contains(&item["link"]["expires_in"].as_u64().unwrap()));
    db.execute(
        if postgres {
            "UPDATE media SET expires=$2 WHERE id=$1"
        } else {
            "UPDATE media SET expires=?2 WHERE id=?1"
        },
        crate::engine::database_test::params![id, media.expires.unwrap()],
    )
    .unwrap();
    for input in [
        json!({"items":[]}),
        json!({"items":[{"kind":"media","id":"invalid"}]}),
        json!({"items":vec![json!({"kind":"media","id":id});33]}),
    ] {
        assert_eq!(
            request(&app, "bob", "POST", "/api/media/resolve", input)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        request(
            &app,
            "unknown",
            "POST",
            "/api/media/resolve",
            json!({"items":[{"kind":"media","id":id}]})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            &format!("/api/media/uploads/{id}/abandon"),
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(
        !store.load(id).await.unwrap().0.deleting,
        "published upload was abandoned"
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke bob user")
        .unwrap();
    let revoked = request(
        &app,
        "bob",
        "POST",
        "/api/media/resolve",
        json!({"items":[{"kind":"media","id":id,"link":true}]}),
    )
    .await;
    assert_eq!(revoked.1["items"][0]["status"], 404);

    app.engine()
        .unwrap()
        .execute(None, None, "/grant bob user")
        .unwrap();
    app.engine()
        .unwrap()
        .execute(None, None, "/user set alice media.user_quota 8 @global")
        .unwrap();
    let denied = request(
        &app,
        "alice",
        "POST",
        "/api/media/uploads",
        json!({"conversation_id":"@direct:carol","filename":"pending.png","size":8}),
    )
    .await;
    assert_eq!(denied.0, StatusCode::BAD_REQUEST, "{}", denied.1);
    assert!(
        !app.engine_read()
            .unwrap()
            .data
            .private
            .contains_key("alice:carol")
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/user set alice media.user_quota 16 @global")
        .unwrap();
    let pending = request(
        &app,
        "alice",
        "POST",
        "/api/media/uploads",
        json!({"conversation_id":"@direct:carol","filename":"pending.png","size":8}),
    )
    .await;
    assert_eq!(pending.0, StatusCode::OK, "{}", pending.1);
    let pending_id = pending.1["media_id"].as_str().unwrap();
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            &format!("/api/media/uploads/{pending_id}/abandon"),
            json!(null)
        )
        .await
        .0,
        StatusCode::OK
    );
    let created =
        crate::engine::media::timestamp().saturating_sub(app.config.media.pending_ttl + 1);
    db.execute(if postgres {
        "UPDATE media SET created=$2,json=(json::jsonb || jsonb_build_object('created',$2::bigint))::text WHERE id=$1"
    } else { "UPDATE media SET created=?2,json=json_set(json,'$.created',?2) WHERE id=?1" }, crate::engine::database_test::params![pending_id, created]).unwrap();
    assert!(cleanup(&app).await.unwrap());
    assert!(
        store.load(pending_id).await.is_err(),
        "old confirmed-deleted staging record was not reaped"
    );
    assert!(
        store.load(id).await.unwrap().0.ready,
        "cleanup deleted a retained attachment"
    );
    assert_eq!(app.io_jobs.available_permits(), 1);
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn native_media_http_and_cleanup_keep_quota_permissions_and_private_reservations_atomic() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite");
    let app = app(Engine::open(&path).unwrap());
    let db = crate::engine::database_test::Connection::open(path).unwrap();
    contract(app, db, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_native_media_http_and_cleanup_keep_quota_permissions_and_private_reservations_atomic()
 {
    let fixture = crate::engine::database_test::PostgresFixture::new();
    let app = app(Engine::open_postgres(&fixture.url).unwrap());
    let db = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    contract(app, db, true).await;
}

async fn shared_media_contract(
    mut app: App,
    db: crate::engine::database_test::Connection,
    postgres: bool,
) {
    let (storage, server) = storage_server().await;
    app.media = Some(storage);
    let room = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("alice"), None, "/room new files")
            .unwrap();
        engine.execute(None, None, "/room add bob #files").unwrap();
        engine.data.rooms["files"].id.clone()
    };
    async fn upload(app: &App, conversation: &str, filename: &str) -> String {
        let (status, ticket) = request(
            app,
            "alice",
            "POST",
            "/api/media/uploads",
            json!({"conversation_id":conversation,"filename":filename,"size":8}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{ticket}");
        let id = ticket["media_id"].as_str().unwrap();
        let (status, result) = request(
            app,
            "alice",
            "POST",
            &format!("/api/media/uploads/{id}/complete"),
            json!({}),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{result}");
        id.to_owned()
    }
    async fn send(app: &App, room: Option<&str>, text: String) {
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "chat_session=alice".parse().unwrap());
        crate::web::commands::execute_input(
            app,
            &headers,
            "alice",
            &crate::web::commands::Input {
                id: 1,
                room: room.map(str::to_owned),
                text,
                markdown: true,
            },
        )
        .await
        .unwrap();
    }
    async fn list(
        router: &Router,
        user: &str,
        path: &str,
        tag: Option<&str>,
    ) -> (StatusCode, String, serde_json::Value) {
        let mut req = Request::builder()
            .uri(path)
            .header(header::COOKIE, format!("chat_session={user}"))
            .header(header::ORIGIN, "http://localhost:5173");
        if let Some(tag) = tag {
            req = req.header(header::IF_NONE_MATCH, tag);
        }
        let response = router
            .clone()
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let tag = response
            .headers()
            .get(header::ETAG)
            .map_or("", |tag| tag.to_str().unwrap())
            .to_owned();
        let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
        if status == StatusCode::NOT_MODIFIED {
            assert!(bytes.is_empty());
        }
        (
            status,
            tag,
            serde_json::from_slice(&bytes).unwrap_or_default(),
        )
    }
    let first = upload(&app, &room, "first.png").await;
    let second = upload(&app, &room, "second.pdf").await;
    db.execute(
        if postgres {
            "UPDATE media SET json=jsonb_set(json::jsonb,'{content_type}',to_jsonb('application/pdf'::text))::text WHERE id=$1"
        } else {
            "UPDATE media SET json=json_set(json,'$.content_type','application/pdf') WHERE id=?1"
        },
        crate::engine::database_test::params![second],
    ).unwrap();
    let unpublished = upload(&app, &room, "unpublished.png").await;
    let library = upload(&app, "@library", "sticker.png").await;
    let direct = upload(&app, "@direct:bob", "direct.png").await;
    let link = |id: &str| format!("![photo](/api/media/{id}/file)");
    let sent_at = crate::engine::media::timestamp();
    send(
        &app,
        Some("files"),
        format!("{} {} {}", link(&first), link(&second), link(&library)),
    )
    .await;
    send(&app, Some("files"), "Text between shares".into()).await;
    send(&app, Some("files"), link(&first)).await;
    send(&app, None, format!("/tell bob {}", link(&direct))).await;

    let router = router(app.clone());
    let room_path = "/api/media?view=files&limit=2";
    let (status, tag, page) = list(&router, "bob", room_path, None).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    let items = page["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["media_id"], first);
    assert_eq!(items[0]["filename"], "first.png");
    assert_eq!(items[0]["content_type"], "image/png");
    assert_eq!(items[0]["sender"], "alice");
    assert_eq!(items[0]["size"], 8);
    assert!(items[0]["sent_at"].as_u64().unwrap() >= sent_at);
    assert!(
        items[0]["message_sequence"].as_u64().unwrap()
            > items[1]["message_sequence"].as_u64().unwrap()
    );
    let cursor = page["next_cursor"].as_str().unwrap();
    let (_, _, older) = list(
        &router,
        "bob",
        &format!("{room_path}&cursor={cursor}"),
        None,
    )
    .await;
    let older_items = older["items"].as_array().unwrap();
    assert_eq!(older_items.len(), 1);
    assert_eq!(
        older_items[0]["message_sequence"],
        items[1]["message_sequence"]
    );
    let pair = [
        items[1]["media_id"].as_str().unwrap(),
        older_items[0]["media_id"].as_str().unwrap(),
    ];
    assert!(pair.contains(&first.as_str()) && pair.contains(&second.as_str()));
    assert!(!pair.contains(&library.as_str()) && !pair.contains(&unpublished.as_str()));
    assert!(older["next_cursor"].is_null());
    assert!(!tag.is_empty());
    assert_eq!(
        list(&router, "bob", room_path, Some(&tag)).await.0,
        StatusCode::NOT_MODIFIED
    );
    assert_eq!(
        list(&router, "carol", room_path, Some(&tag)).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        list(&router, "bob", "/api/media?view=files&cursor=bad", None)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let (_, _, files) = list(
        &router,
        "bob",
        "/api/media?view=files&kind=docs&limit=2",
        None,
    )
    .await;
    assert_eq!(files["items"].as_array().unwrap().len(), 1);
    assert_eq!(files["items"][0]["media_id"], second);
    assert_eq!(files["items"][0]["content_type"], "application/pdf");
    assert!(files["next_cursor"].is_null());
    let (_, _, files) = list(
        &router,
        "bob",
        "/api/media?view=files&kind=media&limit=2",
        None,
    )
    .await;
    let items = files["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert!(items.iter().all(|item| item["media_id"] == first));
    assert!(files["next_cursor"].is_null());

    let (_, direct_tag, dm) = list(&router, "bob", "/api/media?view=%40direct%3Aalice", None).await;
    assert_eq!(dm["items"].as_array().unwrap().len(), 1);
    assert_eq!(dm["items"][0]["media_id"], direct);
    assert_eq!(
        list(
            &router,
            "alice",
            "/api/media?view=%40direct%3Abob",
            Some(&direct_tag)
        )
        .await
        .0,
        StatusCode::NOT_MODIFIED
    );

    // Expiry invalidates a warm page even without a conversation write.
    let expiry = crate::engine::media::timestamp() + 2;
    db.execute(
        if postgres {
            "UPDATE media SET expires=$2 WHERE id=$1"
        } else {
            "UPDATE media SET expires=?2 WHERE id=?1"
        },
        crate::engine::database_test::params![direct, expiry],
    )
    .unwrap();
    let direct_path = "/api/media?view=%40direct%3Aalice&limit=1";
    let (_, before_expiry, dm) = list(&router, "bob", direct_path, None).await;
    assert_eq!(dm["items"][0]["expires_at"], expiry);
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let (status, after_expiry, empty) =
        list(&router, "bob", direct_path, Some(&before_expiry)).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(after_expiry, before_expiry);
    assert_eq!(empty, json!({"items":[],"next_cursor":null}));

    let (message_id, original_tag) = {
        let (_, refetched_tag, _) = list(&router, "alice", room_path, None).await;
        let (_, history) =
            request(&app, "alice", "GET", "/api/history?view=files", json!(null)).await;
        (
            history["messages"].as_array().unwrap().last().unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned(),
            refetched_tag,
        )
    };
    send(&app, Some("files"), format!("/retract {message_id}")).await;
    let (status, new_tag, after_retract) =
        list(&router, "bob", room_path, Some(&original_tag)).await;
    assert_eq!(status, StatusCode::OK, "{after_retract}");
    assert_ne!(new_tag, original_tag);
    assert!(after_retract["next_cursor"].is_null());
    app.engine()
        .unwrap()
        .execute(None, None, "/room kick bob #files")
        .unwrap();
    assert_eq!(
        list(&router, "bob", room_path, Some(&new_tag)).await.0,
        StatusCode::FORBIDDEN
    );
    server.abort();
}

#[tokio::test]
async fn shared_media_pages() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite");
    let app = app(Engine::open(&path).unwrap());
    let db = crate::engine::database_test::Connection::open(path).unwrap();
    shared_media_contract(app, db, false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_shared_media_pages() {
    let fixture = crate::engine::database_test::PostgresFixture::new();
    let app = app(Engine::open_postgres(&fixture.url).unwrap());
    let db = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    shared_media_contract(app, db, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_cancelled_media_reservation_releases_engine_and_orders_revocation() {
    let fixture = crate::engine::database_test::PostgresFixture::new();
    let mut app = app(Engine::open_postgres(&fixture.url).unwrap());
    app.io_jobs = Arc::new(tokio::sync::Semaphore::new(4));
    let (storage, server) = storage_server().await;
    app.media = Some(storage);
    let blocker = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    let hold = blocker.unchecked_transaction().unwrap();
    hold.query_row(
        "SELECT key FROM entities WHERE kind='account' AND key='alice' FOR UPDATE",
        [],
        |row| row.get::<_, String>(0),
    )
    .unwrap();
    let mut changes = app.changes.subscribe();
    let reserving = tokio::spawn({
        let app = app.clone();
        async move {
            request(
                &app,
                "alice",
                "POST",
                "/api/media/uploads",
                json!({"conversation_id":"@direct:bob","filename":"accepted.png","size":8}),
            )
            .await
        }
    });
    let inspect = crate::engine::database_test::Connection::postgres(&fixture.url, false).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        let waiting: bool = inspect.query_row("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT key FROM entities WHERE kind=%FOR UPDATE')", [], |row| row.get(0)).unwrap();
        if waiting {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "reservation did not reach its quota lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(app.engine.try_read().is_ok());
    assert!(
        app.engine_read().unwrap().data.private.is_empty(),
        "pending reservation leaked its directory"
    );
    let config = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        request(&app, "bob", "GET", "/api/media/config", json!(null)),
    )
    .await
    .unwrap();
    assert_eq!(config.0, StatusCode::OK);
    let independent = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        request(
            &app,
            "carol",
            "POST",
            "/api/media/uploads",
            json!({"conversation_id":"@direct:bob","filename":"independent.png","size":8}),
        ),
    )
    .await
    .unwrap();
    assert_eq!(independent.0, StatusCode::OK, "{}", independent.1);
    reserving.abort();
    assert!(reserving.await.unwrap_err().is_cancelled());
    let (started, waiting) = tokio::sync::oneshot::channel();
    let metadata = tokio::task::spawn_blocking({
        let app = app.clone();
        move || {
            started.send(()).unwrap();
            app.engine()
                .unwrap()
                .execute(None, None, "/revoke alice admin")
                .unwrap();
        }
    });
    waiting.await.unwrap();
    tokio::task::yield_now().await;
    assert!(!metadata.is_finished());
    assert!(app.engine.try_read().is_ok());
    hold.rollback().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), metadata)
        .await
        .unwrap()
        .unwrap();
    {
        let engine = app.engine_read().unwrap();
        assert!(engine.data.private.contains_key("alice:bob"));
        assert!(engine.data.private.contains_key("bob:carol"));
        assert_eq!(engine.data.next_sequence, 0);
    }
    let id: String = inspect.query_row("SELECT id FROM media WHERE uploader=(SELECT projection #>> '{id}' FROM entities WHERE kind='account' AND key='alice')", [], |row| row.get(0)).unwrap();
    let store = app.engine_read().unwrap().media_store();
    assert!(!store.load(&id).await.unwrap().0.ready);
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            &format!("/api/media/uploads/{id}/complete"),
            json!(null)
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert!(
        changes.try_recv().is_err(),
        "upload reservations must not broadcast directories"
    );
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn orphan_staging_cleanup_uses_four_requests_and_acknowledges_deletions() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite");
    let app = app(Engine::open(&path).unwrap());
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    let store = app.engine_read().unwrap().media_store();
    let ids = {
        let engine = app.engine().unwrap();
        let ids: Vec<_> = (0..8)
            .map(|_| engine.allocate_avatar("alice", 8).unwrap().id)
            .collect();
        let old =
            crate::engine::media::timestamp().saturating_sub(app.config.media.pending_ttl + 1);
        db.execute("UPDATE media SET deleted=1,created=?1", [old])
            .unwrap();
        ids
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage =
        crate::media::tests::test_storage(&format!("http://{}", listener.local_addr().unwrap()));
    let barrier = Arc::new(tokio::sync::Barrier::new(4));
    let active = Arc::new(AtomicUsize::new(0));
    let maximum = Arc::new(AtomicUsize::new(0));
    let requests = Arc::new(AtomicUsize::new(0));
    let server = tokio::spawn({
        let maximum = maximum.clone();
        let requests = requests.clone();
        async move {
            let mut jobs = tokio::task::JoinSet::new();
            loop {
                let (mut socket, _) = listener.accept().await.unwrap();
                let barrier = barrier.clone();
                let active = active.clone();
                let maximum = maximum.clone();
                let requests = requests.clone();
                jobs.spawn(async move {
                    let mut bytes = Vec::new();
                    while !bytes.windows(4).any(|part| part == b"\r\n\r\n") {
                        let mut chunk = [0;4096];
                        let n = socket.read(&mut chunk).await.unwrap();
                        assert!(n > 0);
                        bytes.extend_from_slice(&chunk[..n]);
                    }
                    assert!(bytes.starts_with(b"DELETE "));
                    requests.fetch_add(1, Ordering::SeqCst);
                    maximum.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    barrier.wait().await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    socket.write_all(b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                });
            }
        }
    });
    let mut app = app;
    app.media = Some(storage);
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(5), cleanup(&app))
            .await
            .unwrap()
            .unwrap()
    );
    assert_eq!(requests.load(Ordering::SeqCst), 8);
    assert_eq!(maximum.load(Ordering::SeqCst), 4);
    for id in ids {
        assert!(store.load(&id).await.is_err());
    }
    server.abort();
    assert!(server.await.unwrap_err().is_cancelled());
}
