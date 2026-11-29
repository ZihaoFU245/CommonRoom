use super::*;

#[test]
#[allow(clippy::panic)] // Deliberately simulate a panic during a state mutation.
fn poisoned_engine_refuses_access_instead_of_reusing_partial_state() {
    let (changes, _) = broadcast::channel(1);
    let app = App {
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
    let engine = app.engine.clone();
    assert!(
        std::thread::spawn(move || {
            let _guard = engine.write().unwrap();
            panic!("simulated partial mutation");
        })
        .join()
        .is_err()
    );
    assert!(app.engine().is_err());
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("chat_session=fixture"),
    );
    let ApiError { status, .. } = auth::authenticate(&app, &headers).unwrap_err();
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(app.engine.is_poisoned());
}

#[tokio::test]
#[allow(clippy::panic)] // Simulate a reader panic while its mutex is held.
async fn poisoned_history_returns_restart_diagnostics_to_http_and_socket_snapshots() {
    let (changes, _) = broadcast::channel(1);
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    engine
        .provision("alice", "hash".into(), false, false)
        .unwrap();
    engine
        .login("fixture".into(), "alice", "hash", None)
        .unwrap();
    let store = engine.history_store().clone();
    assert!(
        std::thread::spawn(move || store.read::<()>(|_| panic!("poison reader")))
            .join()
            .is_err()
    );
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
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("chat_session=fixture"),
    );
    headers.insert(
        header::ORIGIN,
        HeaderValue::from_static("http://localhost:5173"),
    );
    let error = auth::me(
        axum::extract::State(app.clone()),
        headers.clone(),
        axum::extract::Query(Default::default()),
    )
    .await
    .unwrap_err();
    assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(error.message.contains("restart the service"));
    assert!(
        snapshots::value(&app, &headers, false)
            .unwrap_err()
            .contains("restart the service")
    );
}

#[test]
fn engine_readers_overlap_and_io_admission_is_bounded() {
    let (changes, _) = broadcast::channel(1);
    let app = App {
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
    let reader = app.engine_read().unwrap();
    let other = app.clone();
    std::thread::spawn(move || {
        let second_reader = other.engine_read().unwrap();
        assert_eq!(second_reader.revision, 0);
        assert!(other.engine.try_write().is_err());
    })
    .join()
    .unwrap();
    drop(reader);
    assert!(app.engine.try_write().is_ok());
    let permits: Vec<_> = (0..64).map(|_| app.io_permit().unwrap()).collect();
    assert!(app.io_permit().is_err());
    drop(permits);
    assert!(app.io_permit().is_ok());
}

#[tokio::test]
async fn stalled_media_io_does_not_occupy_api_jobs_or_serialize_other_files() {
    use axum::{body::Body, http::Request};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tower::ServiceExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let storage =
        crate::media::tests::test_storage(&format!("http://{}", listener.local_addr().unwrap()));
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    engine
        .provision("alice", "hash".into(), true, false)
        .unwrap();
    engine
        .login("fixture".into(), "alice", "hash", None)
        .unwrap();
    engine
        .execute(Some("alice"), None, "/room new files")
        .unwrap();
    let room = engine.data.rooms["files"].id.clone();
    let first = engine.allocate_media("alice", &room, "first", 1).unwrap();
    let second = engine.allocate_media("alice", &room, "second", 1).unwrap();
    let (changes, _) = broadcast::channel(1);
    let app = App {
        media: Some(storage),
        engine: Arc::new(RwLock::new(engine)),
        attempts: Default::default(),
        changes,
        config: Arc::new(Config::default()),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(1)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    };
    let post = |id: &str| {
        Request::builder()
            .method("POST")
            .uri(format!("/api/media/uploads/{id}/complete"))
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::COOKIE, "chat_session=fixture")
            .body(Body::empty())
            .unwrap()
    };
    let router = router(app.clone());
    let one = tokio::spawn(router.clone().oneshot(post(&first.id)));
    let (mut first_socket, _) =
        tokio::time::timeout(std::time::Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();
    let mut buffer = [0; 4096];
    assert!(first_socket.read(&mut buffer).await.unwrap() > 0);
    assert_eq!(app.io_jobs.available_permits(), 1);
    let ordinary = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/me")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, "chat_session=fixture")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ordinary.status(), StatusCode::OK);
    let two = tokio::spawn(router.clone().oneshot(post(&second.id)));
    let (mut second_socket, _) =
        tokio::time::timeout(std::time::Duration::from_secs(2), listener.accept())
            .await
            .unwrap()
            .unwrap();
    assert!(second_socket.read(&mut buffer).await.unwrap() > 0);
    let duplicate = router.oneshot(post(&first.id)).await.unwrap();
    assert_eq!(duplicate.status(), StatusCode::SERVICE_UNAVAILABLE);
    let failed = b"HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    first_socket.write_all(failed).await.unwrap();
    second_socket
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    assert_eq!(
        one.await.unwrap().unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        two.await.unwrap().unwrap().status(),
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn http_account_admission_preserves_other_accounts_and_releases_capacity() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let app = login_test_app();
    let alice = app.engine_read().unwrap().data.users["alice"].clone();
    {
        let mut engine = app.engine().unwrap();
        engine
            .login("alice-session".into(), "alice", &alice.hash, None)
            .unwrap();
        engine
            .provision("bob", "hash".into(), false, false)
            .unwrap();
        engine
            .login("bob-session".into(), "bob", "hash", None)
            .unwrap();
    }
    let mut leases: Vec<_> = (0..8)
        .map(|_| app.admission.http(alice.id.clone()).unwrap())
        .collect();
    for (token, status) in [
        ("alice-session", StatusCode::TOO_MANY_REQUESTS),
        ("bob-session", StatusCode::OK),
    ] {
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .uri("/api/session")
                    .header(header::COOKIE, format!("chat_session={token}"))
                    .header(header::ORIGIN, "http://localhost:5173")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    }
    leases.pop();
    let response = router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/api/session")
                .header(header::COOKIE, "chat_session=alice-session")
                .header(header::ORIGIN, "http://localhost:5173")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
}
