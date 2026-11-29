use super::*;

#[test]
fn cookies_are_http_only_and_secure_in_production() {
    let config = Config {
        bind: String::new(),
        origins: vec![],
        production: true,
        ..Config::default()
    };
    let (changes, _) = broadcast::channel(1);
    let app = App {
        media: None,
        engine: Arc::new(RwLock::new(
            Engine::open(std::path::Path::new(":memory:")).unwrap(),
        )),
        attempts: Default::default(),
        changes,
        config: Arc::new(config),
        admission: Default::default(),
        io_jobs: Arc::new(tokio::sync::Semaphore::new(64)),
        password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
        snapshots: Default::default(),
        mutations: Default::default(),
        bot_runtimes: Default::default(),
        stopping: Default::default(),
        shutdown: Default::default(),
    };
    let value = cookie(&app, "token", 43200);
    assert!(value.contains("HttpOnly"));
    assert!(value.contains("; Secure"));
    let mut headers = HeaderMap::new();
    headers.insert(
        header::ORIGIN,
        HeaderValue::from_static("https://evil.example"),
    );
    assert!(check_origin(&app, &headers).is_err());
}

#[tokio::test]
async fn login_accepts_unicode_names_and_rejects_disabled_and_missing_accounts() {
    let (changes, _) = broadcast::channel(1);
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    let password = "unicode-password";
    let hash = crate::engine::hash_password(password).unwrap();
    let names = ["界".repeat(32), "😀".repeat(32)];
    for name in &names {
        engine.provision(name, hash.clone(), false, false).unwrap();
    }
    engine.provision("disabled", hash, false, false).unwrap();
    engine
        .execute(None, None, "/user disable disabled")
        .unwrap();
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
    for (name, succeeds) in names
        .iter()
        .map(|n| (n.as_str(), true))
        .chain([("missing", false), ("disabled", false)])
    {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:5173"),
        );
        let input = serde_json::from_value(json!({"username":name,"password":password})).unwrap();
        let result = auth::login(
            axum::extract::State(app.clone()),
            axum::extract::ConnectInfo("127.0.0.1:1234".parse().unwrap()),
            headers,
            Json(input),
        )
        .await;
        if succeeds {
            assert_eq!(result.unwrap().status(), StatusCode::OK);
        } else {
            assert_eq!(result.unwrap_err().status, StatusCode::UNAUTHORIZED);
        }
    }
}

#[tokio::test]
async fn login_throttling_separates_verified_clients_and_ignores_spoofing() {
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
    async fn attempt(app: &App, peer: &str, forwarded: &str) -> StatusCode {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:5173"),
        );
        headers.insert("x-forwarded-for", HeaderValue::from_str(forwarded).unwrap());
        let input = serde_json::from_value(
            json!({"username":uuid::Uuid::new_v4().simple().to_string(),"password":"invalid"}),
        )
        .unwrap();
        auth::login(
            axum::extract::State(app.clone()),
            axum::extract::ConnectInfo(peer.parse().unwrap()),
            headers,
            Json(input),
        )
        .await
        .unwrap_err()
        .status
    }
    for _ in 0..10 {
        assert_eq!(
            attempt(&app, "127.0.0.1:1234", "198.51.100.7").await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        attempt(&app, "127.0.0.1:5678", "::ffff:198.51.100.7").await,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        attempt(&app, "127.0.0.1:1234", "198.51.100.8").await,
        StatusCode::UNAUTHORIZED
    );
    for n in 0..10 {
        assert_eq!(
            attempt(&app, "198.51.100.9:1234", &format!("203.0.113.{n}")).await,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        attempt(&app, "198.51.100.9:5678", "203.0.113.99").await,
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[test]
fn password_jobs_recheck_authority_session_and_target_after_hashing() {
    // One worker runs the command dispatcher; the other queues hashing behind
    // this test barrier, rather than relying on timing sleeps.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        for case in [
            "action",
            "command",
            "target-su",
            "target-disabled-su",
            "target-replaced",
            "session",
            "disabled",
            "creation",
            "sudo-action",
            "sudo-command",
            "sudo-disabled",
            "sudo-session",
            "sudo-target-replaced",
        ] {
            let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
            engine
                .provision("actor", "hash".into(), true, false)
                .unwrap();
            engine
                .provision("target", "hash".into(), false, false)
                .unwrap();
            engine
                .execute(
                    None,
                    None,
                    "/grant actor @account:target x:account.password.reset",
                )
                .unwrap();
            engine
                .execute(None, None, "/grant actor @account:target /user")
                .unwrap();
            if case == "command" {
                engine.execute(None, None, "/revoke actor admin").unwrap();
            }
            engine
                .login("fixture".into(), "actor", "hash", None)
                .unwrap();
            if case.starts_with("sudo-") {
                for permission in ["/sudo", "x:command.sudo"] {
                    engine
                        .execute(None, None, &format!("/grant actor @global {permission}"))
                        .unwrap();
                }
            }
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
            let (release, wait) = std::sync::mpsc::channel();
            let (started, ready) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                let _ = started.send(());
                let _ = wait.recv();
            });
            ready.await.unwrap();
            let job_app = app.clone();
            let text = if case == "creation" {
                "/user new created long-fixture-password user"
            } else if case.starts_with("sudo-") {
                "/sudo /user reset target password long-fixture-password"
            } else {
                "/user reset target password long-fixture-password"
            };
            let job = tokio::spawn(async move {
                let mut headers = HeaderMap::new();
                headers.insert(
                    header::COOKIE,
                    HeaderValue::from_static("chat_session=fixture"),
                );
                let input = super::commands::Input {
                    markdown: false,
                    id: 1,
                    room: None,
                    text: text.into(),
                };
                super::commands::execute_input(&job_app, &headers, "actor", &input).await
            });
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while app.password_jobs.available_permits() == 2 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let expected = {
                let mut e = app.engine().unwrap();
                match case {
                    "sudo-action" => {
                        e.execute(None, None, "/revoke actor @global x:command.sudo")
                            .unwrap();
                    }
                    "sudo-command" => {
                        e.execute(None, None, "/revoke actor @global /sudo")
                            .unwrap();
                    }
                    "action" => {
                        e.execute(
                            None,
                            None,
                            "/revoke actor @account:target x:account.password.reset",
                        )
                        .unwrap();
                    }
                    "command" => {
                        e.execute(None, None, "/revoke actor @account:target /user")
                            .unwrap();
                    }
                    "target-su" => {
                        e.execute(None, None, "/grant target su").unwrap();
                    }
                    "target-disabled-su" => {
                        e.execute(None, None, "/grant target su").unwrap();
                        e.execute(None, None, "/user disable target").unwrap();
                    }
                    "target-replaced" | "sudo-target-replaced" => {
                        e.execute(None, None, "/user delete target").unwrap();
                        e.provision("target", "replacement-hash".into(), false, false)
                            .unwrap();
                        // Regrant on the replacement to ensure rejection checks identity as well as rights.
                        e.execute(
                            None,
                            None,
                            "/grant actor @account:target x:account.password.reset",
                        )
                        .unwrap();
                        e.execute(None, None, "/grant actor @account:target /user")
                            .unwrap();
                    }
                    "session" | "sudo-session" => {
                        e.provision("actor", "rotated-hash".into(), false, true)
                            .unwrap();
                    }
                    "disabled" | "sudo-disabled" => {
                        e.execute(None, None, "/user disable actor").unwrap();
                    }
                    "creation" => {
                        e.execute(None, None, "/revoke actor admin").unwrap();
                    }
                    _ => (),
                }
                e.data.clone()
            };
            release.send(()).unwrap();
            blocker.await.unwrap();
            let error = job.await.unwrap().unwrap_err();
            let expected_error = match case {
                "action" | "sudo-action" => "Permission required",
                "command" | "creation" | "sudo-command" => "Command not permitted",
                "target-su" | "target-disabled-su" => "Only su",
                "target-replaced" | "sudo-target-replaced" => "Account changed",
                "session" | "disabled" | "sudo-session" | "sudo-disabled" => "Please log in",
                _ => "",
            };
            assert!(error.contains(expected_error), "{case}: {error}");
            assert!(
                app.engine().unwrap().data == expected,
                "stale password job committed: {case}"
            );
        }
    });
}

async fn routed_login(app: &App, password: &str, forwarded: &str) -> axum::response::Response {
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    use tower::ServiceExt;
    router(app.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/login")
                .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::CONTENT_TYPE, "application/json")
                .header("x-forwarded-for", forwarded)
                .body(Body::from(
                    json!({"username":"alice","password":password}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn repeated_successful_logins_do_not_spend_failure_allowance_or_need_general_workers() {
    let app = login_test_app();
    let _general = app.io_jobs.clone().acquire_many_owned(64).await.unwrap();
    for _ in 0..12 {
        let response = routed_login(&app, "correct-password", "198.51.100.1").await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.headers().contains_key(header::SET_COOKIE));
    }
    assert_eq!(
        routed_login(&app, "wrong", "198.51.100.1").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        routed_login(&app, "correct-password", "198.51.100.1")
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn login_account_budget_survives_rotating_client_addresses() {
    let app = login_test_app();
    assert_eq!(
        routed_login(&app, "wrong", "198.51.100.1").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        routed_login(&app, "wrong", "198.51.100.99").await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
async fn busy_password_workers_and_malformed_forwarding_do_not_spend_login_allowance() {
    let app = login_test_app();
    let jobs = app
        .password_jobs
        .clone()
        .acquire_many_owned(2)
        .await
        .unwrap();
    for _ in 0..12 {
        assert_eq!(
            routed_login(&app, "wrong", "198.51.100.1").await.status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
    }
    drop(jobs);
    for _ in 0..12 {
        assert_eq!(
            routed_login(&app, "wrong", "198.51.100.1, 10.0.0.1")
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    assert_eq!(
        routed_login(&app, "correct-password", "198.51.100.1")
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn real_login_logout_and_failure_write_only_bounded_auth_event_fields() {
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    use tower::ServiceExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let mut engine = Engine::open(&path).unwrap();
    engine
        .provision(
            "alice",
            crate::engine::hash_password("correct-password").unwrap(),
            false,
            false,
        )
        .unwrap();
    let mut app = login_test_app();
    app.engine = Arc::new(RwLock::new(engine));
    let response = routed_login(&app, "correct-password", "198.51.100.1").await;
    assert_eq!(response.status(), StatusCode::OK);
    let cookie = response.headers()[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let mut changes = app.changes.subscribe();
    let response = router(app.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/logout")
                .extension(ConnectInfo("127.0.0.1:1234".parse::<SocketAddr>().unwrap()))
                .header(header::COOKIE, &cookie)
                .header("x-forwarded-for", "198.51.100.1")
                .header(header::ORIGIN, "http://localhost:5173")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(matches!(changes.try_recv(),Ok(Change::Account(name)) if name=="alice"));
    assert_eq!(
        routed_login(&app, "wrong-password", "198.51.100.1")
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let db = crate::engine::database::Connection::open(&path).unwrap();
    let rows = db
        .prepare("SELECT username,client,outcome FROM auth_events ORDER BY sequence")
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect::<Vec<_>>();
    assert_eq!(
        rows.iter().map(|row| row.2.as_str()).collect::<Vec<_>>(),
        ["success", "logout", "failure"]
    );
    assert!(
        rows.iter()
            .all(|row| row.0 == "alice" && row.1 == "198.51.100.1")
    );
    let mut changes = app.changes.subscribe();
    let response = router(app.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/logout")
                .header(header::ORIGIN, "http://localhost:5173")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(matches!(
        changes.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    assert_eq!(
        db.query_row::<usize, _, _>("SELECT count(*) FROM auth_events", [], |row| row.get(0))
            .unwrap(),
        3
    );
}
