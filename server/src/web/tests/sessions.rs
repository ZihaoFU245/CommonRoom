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
async fn remembered_sign_in_changes_only_the_current_session_and_cookie() {
    use axum::{
        body::{Body, to_bytes},
        http::Request,
    };
    use tower::ServiceExt;

    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let app = super::auth_test_app(Engine::open(&path).unwrap());
    let account = {
        let mut engine = app.engine().unwrap();
        let hash = engine.password_hash("alice").unwrap().to_owned();
        engine
            .login("other-device".into(), "alice", &hash, None)
            .unwrap();
        engine.active_account_id("alice").unwrap().to_owned()
    };
    let login = routed_login(&app, "correct-password", "198.51.100.1").await;
    let initial_cookie = login.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(initial_cookie.contains("Max-Age=43200"));
    let (credentials, _) = initial_cookie.split_once(';').unwrap();
    let (_, token) = credentials.split_once('=').unwrap();
    let update = |id: &str, keep: Option<bool>| {
        let request = Request::post("/api/session")
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::COOKIE, credentials)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"account_id":id,"keep_logged_in":keep}).to_string(),
            ))
            .unwrap();
        router(app.clone()).oneshot(request)
    };
    assert_eq!(
        update("another-account", Some(true))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    let extended = update(&account, Some(true)).await.unwrap();
    assert_eq!(extended.status(), StatusCode::OK);
    let cookie = extended.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(
        cookie.starts_with(credentials)
            && cookie.contains("HttpOnly")
            && cookie.contains("Max-Age=34560000")
    );
    let parse =
        |bytes: &axum::body::Bytes| serde_json::from_slice::<serde_json::Value>(bytes).unwrap();
    let extended = parse(&to_bytes(extended.into_body(), 1024).await.unwrap());
    let repeated = update(&account, None).await.unwrap();
    let repeated = parse(&to_bytes(repeated.into_body(), 1024).await.unwrap());
    assert_eq!(extended["expires"], repeated["expires"]);
    assert_eq!(extended["session_id"], repeated["session_id"]);
    assert!(extended["offline_expires"].as_u64().unwrap() < extended["expires"].as_u64().unwrap());
    {
        let mut engine = app.engine().unwrap();
        let session = engine
            .data
            .sessions
            .get_mut(&crate::engine::session_digest(token))
            .unwrap();
        session.expires = crate::engine::media::timestamp() + 14 * 24 * 60 * 60;
    }
    let renewed = update(&account, None).await.unwrap();
    assert_eq!(renewed.status(), StatusCode::OK);
    assert!(
        renewed.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=34560000")
    );
    let renewed = parse(&to_bytes(renewed.into_body(), 1024).await.unwrap());
    assert_eq!(renewed["session_id"], extended["session_id"]);
    assert!(
        renewed["offline_expires"].as_u64().unwrap()
            <= crate::engine::media::timestamp() + 12 * 60 * 60
    );

    let (status, current) =
        crate::web::media::tests::request(&app, token, "GET", "/api/session", json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        current,
        json!({"ok":true,"account_id":account,"keep_logged_in":true})
    );
    {
        let engine = app.engine_read().unwrap();
        assert!(
            engine.session_expires("other-device").unwrap() < extended["expires"].as_u64().unwrap()
        );
        assert!(
            !engine
                .browser_session("other-device")
                .unwrap()
                .keep_logged_in
        );
    }

    let shortened = update(&account, Some(false)).await.unwrap();
    assert_eq!(shortened.status(), StatusCode::OK);
    assert!(
        shortened.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .contains("Max-Age=43200")
    );
    let shortened = parse(&to_bytes(shortened.into_body(), 1024).await.unwrap());
    assert!(shortened["expires"].as_u64().unwrap() < extended["expires"].as_u64().unwrap());
    let ordinary_refresh = update(&account, None).await.unwrap();
    assert!(ordinary_refresh.headers().get(header::SET_COOKIE).is_none());
    assert_eq!(
        shortened,
        parse(&to_bytes(ordinary_refresh.into_body(), 1024).await.unwrap())
    );
    assert_eq!(
        update(&account, Some(true)).await.unwrap().status(),
        StatusCode::OK
    );
    drop(app);
    let engine = Engine::open(&path).unwrap();
    assert!(engine.browser_session(token).unwrap().keep_logged_in);
    assert!(
        !engine
            .browser_session("other-device")
            .unwrap()
            .keep_logged_in
    );
}

#[tokio::test]
async fn configured_offline_lease_respects_the_actual_session_expiry() {
    use axum::http::header;
    use tower::ServiceExt;
    let mut app = login_test_app();
    Arc::make_mut(&mut app.config).server.offline_session_lease = "7d".into();
    let login = routed_login(&app, "correct-password", "198.51.100.1").await;
    let cookie = login.headers()[header::SET_COOKIE].to_str().unwrap();
    let (credentials, _) = cookie.split_once(';').unwrap();
    let (_, token) = credentials.split_once('=').unwrap();
    let (account, expiry) = {
        let engine = app.engine_read().unwrap();
        (
            engine.active_account_id("alice").unwrap().to_owned(),
            engine.browser_session(token).unwrap().expires,
        )
    };
    let me = router(app.clone())
        .oneshot(
            axum::http::Request::get("/api/me")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, credentials)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(me.status(), StatusCode::OK);
    assert_eq!(me.headers()["x-chat-session-expires"], expiry.to_string());
    let before = crate::engine::media::timestamp();
    let (status, lease) = crate::web::media::tests::request(
        &app,
        token,
        "POST",
        "/api/session",
        json!({"account_id":account,"keep_logged_in":true}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let offline = lease["offline_expires"].as_u64().unwrap();
    let week = 7 * 24 * 60 * 60;
    assert!((before + week..=crate::engine::media::timestamp() + week).contains(&offline));
    assert!(offline < lease["expires"].as_u64().unwrap());
}

#[tokio::test]
async fn signed_in_device_revocation_is_private_durable_and_stops_push() {
    use crate::engine::browser_session_id;
    use crate::web::media::tests::{app, request};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chat.sqlite");
    let app = app(Engine::open(&path).unwrap());
    let (alice, bob) = {
        let mut engine = app.engine().unwrap();
        engine
            .login("alice-other-device".into(), "alice", "hash", None)
            .unwrap();
        engine.push = Some(crate::push::Runtime::new(Some("test-key".into())).0);
        (
            engine.active_account_id("alice").unwrap().to_owned(),
            engine.active_account_id("bob").unwrap().to_owned(),
        )
    };
    let target_token = "alice-other-device";
    let target = browser_session_id(target_token);
    assert_eq!(request(&app, target_token, "POST", "/api/notifications/push", json!({
        "account_id":alice,
        "subscription": {
            "endpoint":"https://fcm.googleapis.com/fcm/send/test",
            "keys":{
                "p256dh":"BLn9b-VR0ca83knDNZ32dCHGyjJp-1riX9ZTN40MqV8K_LpQmLqxC_DoHvqvFXO_nGdAB4W9dogZb_sM-uV4JbY",
                "auth":"_ordMnz7uTCmrpBTeUV4Bw"
            }
        }
    })).await.0, StatusCode::OK);
    let path_api = "/api/session/devices";
    let (status, list) = request(&app, "alice", "GET", path_api, json!(null)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["devices"].as_array().unwrap().len(), 2);
    assert_eq!(list["devices"][0]["id"], browser_session_id("alice"));
    assert_eq!(list["devices"][0]["current"], true);
    assert_eq!(list["devices"][1]["id"], target);
    assert_eq!(list["devices"][1]["current"], false);
    assert_eq!(
        request(&app, "bob", "GET", path_api, json!(null)).await.1["devices"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        request(
            &app,
            "bob",
            "POST",
            path_api,
            json!({"account_id":bob,"device_id":target})
        )
        .await
        .0,
        StatusCode::OK
    );
    assert!(
        app.engine_read()
            .unwrap()
            .browser_session(target_token)
            .is_some()
    );
    assert_eq!(
        request(
            &app,
            "alice",
            "POST",
            path_api,
            json!({"account_id":alice,"device_id":browser_session_id("alice")})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    let mut changes = app.changes.subscribe();
    for _ in 0..2 {
        assert_eq!(
            request(
                &app,
                "alice",
                "POST",
                path_api,
                json!({"account_id":alice,"device_id":target})
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    assert!(matches!(changes.try_recv(), Ok(Change::Account(name)) if name == "alice"));
    assert!(changes.try_recv().is_err());
    for path in ["/api/me", "/api/session"] {
        let (status, response) = request(&app, target_token, "GET", path, json!(null)).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert_eq!(response["code"], "session_revoked");
    }
    assert!(
        app.engine_read()
            .unwrap()
            .push_subscription(&crate::engine::session_digest(target_token))
            .is_none()
    );
    assert_eq!(
        request(
            &app,
            target_token,
            "POST",
            "/api/session",
            json!({"account_id":alice})
        )
        .await
        .0,
        StatusCode::UNAUTHORIZED
    );
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    assert!(reopened.browser_session(target_token).is_none());
    assert!(reopened.remotely_revoked_device(target_token));
    assert!(reopened.browser_session("alice").is_some());
    assert!(reopened.browser_session("bob").is_some());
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
    let db = crate::engine::database_test::Connection::open(&path).unwrap();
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
