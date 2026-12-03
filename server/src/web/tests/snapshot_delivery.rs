use super::*;

#[test]
fn baselines_survive_unrelated_history_and_sessions_but_refresh_visible_changes() {
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    engine
        .provision("alice", "hash".into(), true, false)
        .unwrap();
    engine
        .provision("bob", "hash".into(), false, false)
        .unwrap();
    engine
        .execute(Some("alice"), None, "/room new visible")
        .unwrap();
    engine
        .execute(Some("alice"), Some("visible"), "/room add bob")
        .unwrap();
    engine.execute(None, None, "/room new hidden").unwrap();
    engine.login("bob".into(), "bob", "hash", None).unwrap();
    let mut app = login_test_app();
    app.engine = Arc::new(RwLock::new(engine));
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_static("chat_session=bob"));
    let baseline = snapshots::value(&app, &headers, false).unwrap();
    {
        let mut engine = app.engine().unwrap();
        engine
            .execute(None, Some("hidden"), "hidden content")
            .unwrap();
        engine
            .login("temporary".into(), "alice", "hash", None)
            .unwrap();
        engine.logout("temporary").unwrap();
    }
    let unchanged = snapshots::value(&app, &headers, false).unwrap();
    assert_eq!(baseline.as_str().as_ptr(), unchanged.as_str().as_ptr());
    assert!(!unchanged.contains("hidden content"));
    app.engine()
        .unwrap()
        .execute(Some("alice"), Some("visible"), "visible content")
        .unwrap();
    let changed = snapshots::value(&app, &headers, false).unwrap();
    assert_ne!(baseline.as_str().as_ptr(), changed.as_str().as_ptr());
    assert!(changed.contains("visible content"));
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke bob user #visible")
        .unwrap();
    let revoked = snapshots::value(&app, &headers, false).unwrap();
    assert!(!revoked.contains("visible content"));
    let parsed: serde_json::Value = serde_json::from_str(&revoked).unwrap();
    assert!(parsed["rooms"].as_array().unwrap().is_empty());
}

#[test]
fn socket_baselines_share_concurrent_builds_and_recheck_credentials_and_mutations() {
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    engine
        .provision("alice", "hash".into(), true, false)
        .unwrap();
    engine
        .execute(Some("alice"), None, "/room new support")
        .unwrap();
    engine
        .execute(Some("alice"), Some("support"), "initial")
        .unwrap();
    engine
        .provision("bob", "hash".into(), false, false)
        .unwrap();
    engine
        .execute(Some("alice"), Some("support"), "/room add bob")
        .unwrap();
    engine.login("bob".into(), "bob", "hash", None).unwrap();
    engine.login("one".into(), "alice", "hash", None).unwrap();
    engine.login("two".into(), "alice", "hash", None).unwrap();
    let (changes, _) = broadcast::channel(1);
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
    app.update_presence(None, Some("alice")).unwrap();
    let barrier = Arc::new(std::sync::Barrier::new(8));
    let workers: Vec<_> = (0..8)
        .map(|index| {
            let app = app.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let mut headers = HeaderMap::new();
                headers.insert(
                    header::COOKIE,
                    HeaderValue::from_static(if index % 2 == 0 {
                        "chat_session=one"
                    } else {
                        "chat_session=two"
                    }),
                );
                barrier.wait();
                snapshots::value(&app, &headers, false).unwrap()
            })
        })
        .collect();
    let values: Vec<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert!(
        values
            .iter()
            .all(|value| value.as_str().as_ptr() == values[0].as_str().as_ptr())
    );
    assert_eq!(
        app.engine_read().unwrap().history_store().stats().unwrap()["misses"],
        1
    );
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_static("chat_session=two"));
    let mut events = app.changes.subscribe();
    app.update_presence(None, Some("alice")).unwrap();
    app.update_presence(Some("alice"), None).unwrap();
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    assert_eq!(
        snapshots::value(&app, &headers, false)
            .unwrap()
            .as_str()
            .as_ptr(),
        values[0].as_str().as_ptr()
    );
    // Read-only commands acquire no mutation epoch and preserve cached buffers.
    app.engine()
        .unwrap()
        .execute(Some("alice"), None, "/help")
        .unwrap();
    assert_eq!(
        snapshots::value(&app, &headers, false)
            .unwrap()
            .as_str()
            .as_ptr(),
        values[0].as_str().as_ptr()
    );
    assert!(
        app.engine_read()
            .unwrap()
            .read_command(Some("alice"), None, "/whoami")
            .unwrap()
            .is_ok()
    );
    // Simulate a token expiring while the user's cached baseline remains available.
    app.engine
        .write()
        .unwrap()
        .data
        .sessions
        .get_mut(&crate::engine::session_digest("one"))
        .unwrap()
        .expires = 0;
    let mut expired = HeaderMap::new();
    expired.insert(header::COOKIE, HeaderValue::from_static("chat_session=one"));
    assert!(snapshots::value(&app, &expired, false).is_err());
    assert_eq!(
        snapshots::value(&app, &headers, false)
            .unwrap()
            .as_str()
            .as_ptr(),
        values[0].as_str().as_ptr()
    );
    app.engine()
        .unwrap()
        .execute(Some("alice"), Some("support"), "changed")
        .unwrap();
    let changed = snapshots::value(&app, &headers, false).unwrap();
    assert!(changed.contains("changed"));
    assert_ne!(changed.as_str().as_ptr(), values[0].as_str().as_ptr());
    let mut bob_headers = HeaderMap::new();
    bob_headers.insert(header::COOKIE, HeaderValue::from_static("chat_session=bob"));
    assert!(
        snapshots::value(&app, &bob_headers, false)
            .unwrap()
            .contains("changed")
    );
    let bob_before_read = snapshots::value(&app, &bob_headers, false).unwrap();
    let sequence = app.engine_read().unwrap().data.next_sequence;
    app.engine()
        .unwrap()
        .mark_read("alice", "support", sequence)
        .unwrap();
    let bob_after_read = snapshots::value(&app, &bob_headers, false).unwrap();
    assert_eq!(
        bob_before_read.as_str().as_ptr(),
        bob_after_read.as_str().as_ptr()
    );
    let alice_after_read = snapshots::value(&app, &headers, false).unwrap();
    assert_ne!(
        changed.as_str().as_ptr(),
        alice_after_read.as_str().as_ptr()
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke bob user #support")
        .unwrap();
    let revoked = snapshots::value(&app, &bob_headers, false).unwrap();
    let snapshot: serde_json::Value = serde_json::from_str(&revoked).unwrap();
    assert!(snapshot["rooms"].as_array().unwrap().is_empty());
    app.engine().unwrap().logout("two").unwrap();
    assert!(snapshots::value(&app, &headers, false).is_err());
}

#[tokio::test]
async fn browser_json_revalidates_only_after_current_access_checks() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    let mut app = login_test_app();
    std::sync::Arc::make_mut(&mut app.config)
        .server
        .client_metrics_sample_percent = Some(25);
    {
        let mut engine = app.engine_api().unwrap();
        let hash = engine.password_hash("alice").unwrap().to_owned();
        engine
            .login("etag-session".into(), "alice", &hash, None)
            .unwrap();
        engine.execute(None, None, "/room new team").unwrap();
        engine.execute(None, None, "/room add alice #team").unwrap();
        engine
            .execute(Some("alice"), Some("team"), "First message")
            .unwrap();
    }
    let routes = router(app.clone());
    let get = |path: &str, condition: Option<&str>, colors: bool| {
        let mut request = Request::builder()
            .uri(path)
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::COOKIE, "chat_session=etag-session");
        if let Some(condition) = condition {
            request = request.header(header::IF_NONE_MATCH, condition);
        }
        if colors {
            request = request.header("x-chat-name-colors", "1");
        }
        routes.clone().oneshot(request.body(Body::empty()).unwrap())
    };
    let history = "/api/history?view=team";
    let mut history_tag = None;
    for path in [
        history,
        "/api/me",
        "/api/bot-commands",
        "/api/library",
        "/api/media/config",
    ] {
        let initial = get(path, None, false).await.unwrap();
        assert_eq!(initial.status(), StatusCode::OK, "{path}");
        if path == "/api/me" {
            assert_eq!(initial.headers()["x-chat-client-metrics"], "25, 2");
            assert_eq!(
                initial.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS],
                "X-Chat-Client-Metrics, X-Chat-Session-Expires, X-Chat-Session-Id"
            );
            assert!(
                initial.headers()["x-chat-session-expires"]
                    .to_str()
                    .unwrap()
                    .parse::<u64>()
                    .is_ok_and(|seconds| seconds > 0)
            );
        } else {
            assert!(!initial.headers().contains_key("x-chat-client-metrics"));
        }
        let tag = initial.headers()[header::ETAG].to_str().unwrap();
        let strong = tag.strip_prefix("W/").unwrap();
        let condition = format!(r#""other,tag", {strong}"#);
        let validated = get(path, Some(&condition), false).await.unwrap();
        assert_eq!(validated.status(), StatusCode::NOT_MODIFIED, "{path}");
        if path == "/api/me" {
            assert_eq!(validated.headers()["x-chat-client-metrics"], "25, 2");
            assert_eq!(
                validated.headers()["x-chat-session-expires"],
                initial.headers()["x-chat-session-expires"]
            );
        }
        for name in [
            header::ETAG,
            header::CACHE_CONTROL,
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
        ] {
            assert_eq!(validated.headers()[&name], initial.headers()[&name]);
        }
        let vary = validated.headers().get_all(header::VARY);
        assert!(vary.iter().any(|value| value == "Origin"));
        assert!(
            vary.iter()
                .any(|value| value.to_str().unwrap().contains("Cookie"))
        );
        assert_eq!(
            validated.headers()[header::CACHE_CONTROL],
            "private, no-cache"
        );
        if path == history || path == "/api/me" {
            assert!(
                vary.iter()
                    .any(|value| value.to_str().unwrap().contains("X-Chat-Name-Colors"))
            );
            let projected = get(path, Some(tag), true).await.unwrap();
            assert_eq!(projected.status(), StatusCode::OK);
            assert_ne!(projected.headers()[header::ETAG], tag);
        }
        assert!(to_bytes(validated.into_body(), 0).await.unwrap().is_empty());
        if path == history {
            history_tag = Some(tag.to_owned());
        }
    }
    let tag = history_tag.as_deref().unwrap();
    {
        let mut engine = app.engine_api().unwrap();
        engine
            .execute(Some("alice"), Some("team"), "Second message")
            .unwrap();
    }
    let changed = get(history, Some(tag), false).await.unwrap();
    assert_eq!(changed.status(), StatusCode::OK);
    assert_ne!(changed.headers()[header::ETAG], tag);
    let body = to_bytes(changed.into_body(), 8192).await.unwrap();
    let page: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(page["messages"].as_array().unwrap().len(), 2);

    app.engine_api().unwrap().logout("etag-session").unwrap();
    for path in [
        history,
        "/api/me",
        "/api/bot-commands",
        "/api/library",
        "/api/media/config",
    ] {
        let revoked = get(path, Some("*"), false).await.unwrap();
        assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(revoked.headers()[header::CACHE_CONTROL], "no-store");
        assert!(!revoked.headers().contains_key(header::ETAG));
    }

    let metrics = app.admission.metrics.stats();
    assert_eq!(metrics["routes"]["/api/history"]["not_modified"], 1);
    assert_eq!(metrics["routes"]["/api/history"]["completed"], 5);
    let etag = &metrics["routes"]["/api/history"]["etag"];
    assert_eq!(etag["not_modified"], 1);
    assert_eq!(etag["conditional_200"], 2);
    for (key, count) in [("not_modified_buckets", 1), ("conditional_200_buckets", 2)] {
        let samples: u64 = etag[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n.as_u64().unwrap())
            .sum();
        assert_eq!(samples, count);
    }
    let rendered = crate::system::Command::Metrics.execute(&app).await.unwrap();
    assert!(rendered.contains("## ETag revalidation"));
    assert!(rendered.contains("| `/api/history.reuse_rate` | 33.33% |"));
}
