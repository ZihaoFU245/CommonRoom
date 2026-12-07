use super::*;

#[tokio::test]
async fn unauthenticated_uploads_do_not_reveal_storage_configuration_or_hint_validation() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let (changes, _) = broadcast::channel(1);
    let mut app = App {
        media: None,
        engine: Arc::new(RwLock::new(
            Engine::open(std::path::Path::new(":memory:")).unwrap(),
        )),
        attempts: Default::default(),
        changes,
        config: Arc::new(Config::default()),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(64)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    };
    for enabled in [false, true] {
        if enabled {
            app.media = Some(crate::media::tests::test_storage("http://127.0.0.1:1"));
        }
        let request = Request::builder().method("POST").uri("/api/media/uploads")
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"conversation_id":"missing","filename":"file","size":8,"hints":{"unknown":"bad"}}"#)).unwrap();
        let response = router(app.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let request = Request::builder()
            .method("POST")
            .uri("/api/avatars/uploads")
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"size":8}"#))
            .unwrap();
        let response = router(app.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn avatar_api_is_self_service_authenticated_origin_checked_and_broadcast() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    for name in ["alice", "bob"] {
        engine.provision(name, "hash".into(), false, false).unwrap();
        engine.login(name.into(), name, "hash", None).unwrap();
    }
    let (changes, mut notifications) = broadcast::channel(8);
    engine.set_avatar_hosts(["example.com".into()].into());
    let app = App {
        media: None,
        engine: Arc::new(RwLock::new(engine)),
        attempts: Default::default(),
        changes,
        config: Arc::new(Config::default()),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(64)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    };
    let routes = router(app.clone());
    for (cookie, origin, body, status) in [
        (
            "",
            "http://localhost:5173",
            r#"{"url":"https://example.com/a.png"}"#,
            StatusCode::UNAUTHORIZED,
        ),
        (
            "alice",
            "https://evil.example",
            r#"{"url":"https://example.com/a.png"}"#,
            StatusCode::FORBIDDEN,
        ),
        (
            "alice",
            "http://localhost:5173",
            r#"{"url":"javascript:alert(1)"}"#,
            StatusCode::BAD_REQUEST,
        ),
        (
            "alice",
            "http://localhost:5173",
            r#"{"url":"https://example.com/a.png","user":"bob"}"#,
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "alice",
            "http://localhost:5173",
            r#"{"url":"https://example.com/a.png"}"#,
            StatusCode::OK,
        ),
    ] {
        let response = routes
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/avatars")
                    .header(header::ORIGIN, origin)
                    .header(header::COOKIE, format!("chat_session={cookie}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }
    assert!(matches!(notifications.try_recv(), Ok(Change::Avatar(_))));
    let revision = app.engine_read().unwrap().revision;
    let repeated = routes
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/avatars")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, "chat_session=alice")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"url":"https://example.com/a.png"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(repeated.status(), StatusCode::OK);
    assert_eq!(app.engine_read().unwrap().revision, revision);
    assert!(matches!(
        notifications.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    assert_eq!(
        app.engine_read().unwrap().avatar_directory()["alice"],
        "https://example.com/a.png"
    );
    assert!(
        !app.engine_read()
            .unwrap()
            .avatar_directory()
            .contains_key("bob")
    );
    let response = routes
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/avatars")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, "chat_session=alice")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(r#"{"url":null}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(app.engine_read().unwrap().avatar_directory().is_empty());
    let media = {
        let mut engine = app.engine_api().unwrap();
        let mut media = engine.allocate_avatar("alice", 64).unwrap();
        media.ready = true;
        media.content_type = "image/png".into();
        media.object_key = media.final_key();
        engine.finish_avatar("alice", &media).unwrap();
        media
    };
    let routes = router(app.clone());
    let body = json!({"items":[{"kind":"avatars","id":media.id}]}).to_string();
    for (cookie, origin, status) in [
        ("", "http://localhost:5173", StatusCode::UNAUTHORIZED),
        ("bob", "https://evil.example", StatusCode::FORBIDDEN),
        ("bob", "http://localhost:5173", StatusCode::OK),
    ] {
        let response = routes
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/media/resolve")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::ORIGIN, origin)
                    .header(header::COOKIE, format!("chat_session={cookie}"))
                    .body(Body::from(body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    }
    app.engine_api()
        .unwrap()
        .execute(None, None, "/revoke bob user @global")
        .unwrap();
    let response = routes
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/resolve")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, "chat_session=bob")
                .body(Body::from(body.clone()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let value: serde_json::Value = serde_json::from_slice(
        &axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(value["items"][0]["status"], 404);
}

#[tokio::test]
async fn media_and_avatar_storage_failures_are_retryable_instead_of_invalid_requests() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut engine = Engine::open(&path).unwrap();
    engine
        .provision("alice", "hash".into(), false, false)
        .unwrap();
    engine
        .login("fixture".into(), "alice", "hash", None)
        .unwrap();
    let mut app = login_test_app();
    app.engine = Arc::new(RwLock::new(engine));
    app.media = Some(crate::media::tests::test_storage("http://127.0.0.1:1"));
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject_upload BEFORE INSERT ON media BEGIN SELECT RAISE(FAIL,'injected database failure'); END;").unwrap();
    for (method, path, body, status, code) in [
        (
            "POST",
            "/api/avatars/uploads",
            r#"{"size":8}"#,
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
        ),
        (
            "POST",
            "/api/avatars/uploads",
            r#"{"size":0}"#,
            StatusCode::BAD_REQUEST,
            "invalid_request",
        ),
    ] {
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(path)
                    .header(header::COOKIE, "chat_session=fixture")
                    .header(header::ORIGIN, "http://localhost:5173")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        let value: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(value["code"], code);
        assert!(!value["error"].as_str().unwrap().contains("injected"));
    }
    db.execute_batch("DROP TABLE media;").unwrap();
    for kind in ["media", "avatars"] {
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/media/resolve")
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::COOKIE, "chat_session=fixture")
                    .header(header::ORIGIN, "http://localhost:5173")
                    .body(Body::from(
                        json!({"items":[{"kind":kind,"id":uuid::Uuid::nil().to_string()}]})
                            .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let value: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(value["code"], "unavailable");
        assert_eq!(value["retryable"], true);
    }
}

#[tokio::test]
async fn avatar_http_budget_preserves_noops_other_accounts_and_committed_profile() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let app = login_test_app();
    {
        let mut engine = app.engine_api().unwrap();
        engine.set_avatar_hosts(["example.com".into()].into());
        for name in ["alice", "bob"] {
            engine
                .provision(name, "hash".into(), false, name == "alice")
                .unwrap();
            engine.login(name.into(), name, "hash", None).unwrap();
        }
    }
    let routes = router(app.clone());
    for (user, index, expected) in [
        ("alice", 0, 200),
        ("alice", 1, 200),
        ("alice", 2, 200),
        ("alice", 3, 200),
        ("alice", 4, 429),
        ("alice", 3, 200),
        ("bob", 0, 200),
    ] {
        let response = routes
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/avatars")
                    .header(header::ORIGIN, "http://localhost:5173")
                    .header(header::COOKIE, format!("chat_session={user}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"url":format!("https://example.com/{index}.png")}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status().as_u16(), expected);
        if expected == 429 {
            let value: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap())
                    .unwrap();
            assert_eq!(value["code"], "rate_limited");
            assert_eq!(value["retryable"], true);
        }
    }
    assert_eq!(
        app.engine_read().unwrap().avatar_directory()["alice"],
        "https://example.com/3.png"
    );
}

#[tokio::test]
async fn expired_attachment_resolution_never_grants_file_access() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut engine = Engine::open(&path).unwrap();
    for (user, admin) in [("alice", true), ("bob", false)] {
        engine.provision(user, "hash".into(), admin, false).unwrap();
        engine.login(user.into(), user, "hash", None).unwrap();
    }
    engine
        .execute(Some("alice"), None, "/room new files")
        .unwrap();
    let room = engine.data.rooms["files"].id.clone();
    let mut media = engine
        .allocate_media("alice", &room, "report-原稿.pdf", 8)
        .unwrap();
    media.ready = true;
    media.object_key = media.final_key();
    media.content_type = "application/pdf".into();
    engine.finish_media("alice", &media).unwrap();
    let file = format!("/api/media/{}/file", media.id);
    let link = format!("[report]({file})");
    engine.execute(Some("alice"), Some("files"), &link).unwrap();
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
    db.execute("UPDATE media SET expires=1 WHERE id=?1", [&media.id])
        .unwrap();
    let mut app = login_test_app();
    app.engine = Arc::new(RwLock::new(engine));
    app.media = Some(crate::media::tests::test_storage("http://127.0.0.1:1"));
    let resolve = |app: App, user: &str| {
        router(app).oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/media/resolve")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, format!("chat_session={user}"))
                .body(Body::from(
                    json!({"items":[{"kind":"media","id":media.id,"link":true}]}).to_string(),
                ))
                .unwrap(),
        )
    };
    for cleaned in [false, true] {
        if cleaned {
            let engine = app.engine_read().unwrap();
            engine.expired_media().unwrap();
            engine.remove_media_record(&media.id).unwrap();
        }
        let response = resolve(app.clone(), "alice").await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let value: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
        let item = &value["items"][0];
        assert_eq!(item["status"], 200);
        assert_eq!(item["info"]["filename"], "report-原稿.pdf");
        assert_eq!(item["info"]["expired"], true);
        assert_eq!(item["info"]["expires"], 1);
        assert!(item.get("link").is_none());

        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .uri(&file)
                    .header(header::ORIGIN, "http://localhost:5173")
                    .header(header::COOKIE, "chat_session=alice")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
    let message_id = app
        .engine_read()
        .unwrap()
        .history("alice", "files")
        .unwrap()
        .messages[0]
        .id
        .clone();
    app.engine()
        .unwrap()
        .execute(
            Some("alice"),
            Some("files"),
            &format!("/retract {message_id}"),
        )
        .unwrap();
    let response = resolve(app, "alice").await.unwrap();
    let value: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(value["items"][0]["status"], 404);
}
