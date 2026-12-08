use super::*;

#[tokio::test]
async fn remote_client_cors_is_explicit_and_excludes_bot_credentials() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let mut app = login_test_app();
    Arc::make_mut(&mut app.config).origins = vec![
        "https://ui.example.com".into(),
        "https://second.example.com".into(),
    ];
    Arc::make_mut(&mut app.config).base_url = "/server/".into();
    for (origin, method, headers, path, allowed) in [
        (
            "https://ui.example.com",
            "POST",
            "content-type, x-chat-name-colors",
            "/server/api/login",
            true,
        ),
        (
            "https://evil.example.com",
            "POST",
            "content-type",
            "/server/api/login",
            false,
        ),
        (
            "https://second.example.com",
            "GET",
            "x-chat-name-colors",
            "/server/api/me",
            true,
        ),
        (
            "https://ui.example.com",
            "DELETE",
            "content-type",
            "/server/api/login",
            false,
        ),
        (
            "https://ui.example.com",
            "GET",
            "authorization",
            "/server/api/me",
            false,
        ),
        (
            "https://ui.example.com",
            "POST",
            "content-type",
            "/server/api/bot/future-command",
            false,
        ),
    ] {
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri(path)
                    .header(header::ORIGIN, origin)
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, method)
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, headers)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status() == StatusCode::NO_CONTENT, allowed);
        assert_eq!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_MAX_AGE)
                .map(|value| value.as_bytes()),
            allowed.then_some(b"600".as_slice())
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        if allowed {
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
                origin
            );
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
                "true"
            );
        }
        if path.contains("/bot/") || origin.contains("evil") {
            assert!(
                !response
                    .headers()
                    .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            );
        }
    }
    let response = router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/server/api/me")
                .header(header::ORIGIN, "https://ui.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(
        !response
            .headers()
            .contains_key(header::ACCESS_CONTROL_MAX_AGE)
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "https://ui.example.com"
    );
    let mut headers = HeaderMap::new();
    headers.insert(header::ORIGIN, "https://ui.example.com".parse().unwrap());
    assert!(check_origin(&app, &headers).is_ok());
    headers.insert(header::ORIGIN, "https://evil.example.com".parse().unwrap());
    assert!(check_origin(&app, &headers).is_err());
    Arc::make_mut(&mut app.config).origins = vec!["*".into()];
    for origin in ["https://first.example.com", "https://second.example.com"] {
        headers.insert(header::ORIGIN, origin.parse().unwrap());
        assert!(check_origin(&app, &headers).is_ok());
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/server/api/login")
                    .header(header::ORIGIN, origin)
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(response.headers()[header::ACCESS_CONTROL_MAX_AGE], "600");
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            origin
        );
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_CREDENTIALS],
            "true"
        );
        assert!(
            response
                .headers()
                .get_all(header::VARY)
                .iter()
                .any(|value| value == "Origin")
        );
    }
    headers.insert(header::ORIGIN, "null".parse().unwrap());
    assert!(check_origin(&app, &headers).is_err());
}

#[test]
fn proxy_trust_uses_the_socket_peer() {
    let config = Config::default();
    assert!(trusted_proxy(&config, "127.0.0.1".parse().unwrap()));
    assert!(trusted_proxy(&config, "::ffff:127.0.0.1".parse().unwrap()));
    assert!(!trusted_proxy(&config, "127.0.0.2".parse().unwrap()));
    assert!(!trusted_proxy(&config, "10.0.0.2".parse().unwrap()));
}

#[test]
fn real_ip_requires_trusted_peer_and_one_valid_address() {
    let mut config = Config::default();
    let proxy = "127.0.0.1".parse().unwrap();
    let client: std::net::IpAddr = "198.51.100.7".parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", HeaderValue::from_static("198.51.100.7"));
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        client
    );
    assert_eq!(
        security::client_ip(&config, "::ffff:127.0.0.1".parse().unwrap(), &headers).unwrap(),
        client
    );
    let untrusted: std::net::IpAddr = "198.51.100.8".parse().unwrap();
    assert_eq!(
        security::client_ip(&config, untrusted, &headers).unwrap(),
        untrusted
    );
    for value in [
        "",
        "unknown",
        "198.51.100.7:1234",
        "198.51.100.7, 198.51.100.8",
    ] {
        headers.insert("x-forwarded-for", HeaderValue::from_str(value).unwrap());
        assert!(security::client_ip(&config, proxy, &headers).is_err());
    }
    headers.insert(
        "x-forwarded-for",
        HeaderValue::from_static("::ffff:198.51.100.7"),
    );
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        client
    );
    headers.insert("x-forwarded-for", HeaderValue::from_static("2001:db8::7"));
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        "2001:db8::7".parse::<std::net::IpAddr>().unwrap()
    );
    headers.append("x-forwarded-for", HeaderValue::from_static("198.51.100.8"));
    assert!(security::client_ip(&config, proxy, &headers).is_err());
    headers.clear();
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        proxy
    );
    headers.insert("x-real-ip", HeaderValue::from_static("198.51.100.7"));
    config.set_real_ip_from = Some("X-Real-IP".into());
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        client
    );
    config.set_real_ip_from = None;
    assert_eq!(
        security::client_ip(&config, proxy, &headers).unwrap(),
        proxy
    );
}

#[tokio::test]
async fn session_gets_require_trusted_origin_or_same_origin_fetch_metadata() {
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;
    let (changes, _) = broadcast::channel(1);
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    engine
        .provision("alice", "hash".into(), true, false)
        .unwrap();
    engine
        .execute(Some("alice"), None, "/room new support")
        .unwrap();
    engine
        .login("fixture".into(), "alice", "hash", None)
        .unwrap();
    engine
        .execute(None, Some("support"), "/bot new helper")
        .unwrap();
    let credential = engine
        .execute(None, None, "/bot token new helper read-tests")
        .unwrap()
        .lines()
        .last()
        .unwrap()
        .to_owned();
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
    for path in ["/api/me", "/api/history?view=support"] {
        for (origin, site, status) in [
            (Some("http://localhost:5173"), None, StatusCode::OK),
            (None, Some("same-origin"), StatusCode::OK),
            (
                Some("https://evil.example"),
                Some("same-origin"),
                StatusCode::FORBIDDEN,
            ),
            (None, Some("same-site"), StatusCode::FORBIDDEN),
            (None, Some("cross-site"), StatusCode::FORBIDDEN),
            (None, None, StatusCode::FORBIDDEN),
        ] {
            let mut builder = Request::builder()
                .uri(path)
                .header(header::COOKIE, "chat_session=fixture");
            if let Some(origin) = origin {
                builder = builder.header(header::ORIGIN, origin);
            }
            if let Some(site) = site {
                builder = builder.header("sec-fetch-site", site);
            }
            let response = router(app.clone())
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{path}: {origin:?}, {site:?}");
        }
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::AUTHORIZATION, format!("Bearer {credential}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        // Bearer credentials select v2 on shared paths and must name the version.
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::AUTHORIZATION, format!("Bearer {credential}"))
                    .header("bot-api-version", "2")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn production_ingress_rejections_always_have_security_headers() {
    use axum::{body::Body, extract::ConnectInfo, http::Request};
    use tower::ServiceExt;
    let mut app = login_test_app();
    app.config = Arc::new(Config {
        production: true,
        origins: vec!["https://chat.example.com".into()],
        ..Config::default()
    });
    for (peer, proto, status) in [
        ("127.0.0.2:1234", "https", StatusCode::FORBIDDEN),
        ("127.0.0.1:1234", "http", StatusCode::BAD_REQUEST),
        ("127.0.0.1:1234", "https", StatusCode::OK),
    ] {
        let response = router(app.clone())
            .oneshot(
                Request::builder()
                    .uri("/api/health")
                    .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
                    .header("x-forwarded-proto", proto)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(
            response.headers()[header::STRICT_TRANSPORT_SECURITY],
            "max-age=31536000"
        );
        assert!(
            response
                .headers()
                .contains_key(header::CONTENT_SECURITY_POLICY)
        );
        if status == StatusCode::OK {
            assert_eq!(
                response.headers()[header::CONTENT_TYPE],
                "text/plain; charset=utf-8"
            );
            assert_eq!(
                axum::body::to_bytes(response.into_body(), 2).await.unwrap(),
                "ok"
            );
        }
    }
}

#[tokio::test]
async fn untrusted_origins_are_refused_before_handlers_run() {
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::Request,
        middleware,
        routing::post,
    };
    use tower::ServiceExt;

    let mut app = login_test_app();
    Arc::make_mut(&mut app.config).origins = vec!["https://ui.example.com".into()];
    Arc::make_mut(&mut app.config).base_url = "/server/".into();
    let router = Router::new()
        .route(
            "/server/api/write",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .layer(middleware::from_fn_with_state(
            app,
            super::security::security,
        ));

    let rejected = router
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/server/api/write")
                .header(header::ORIGIN, "https://evil.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    assert_eq!(rejected.headers()[header::CONTENT_TYPE], "application/json");
    let body = to_bytes(rejected.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({
            "error": "Untrusted request origin.",
            "code": "forbidden",
            "retryable": false,
        })
    );

    let accepted = router
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/server/api/write")
                .header(header::ORIGIN, "https://ui.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(accepted.status(), StatusCode::NO_CONTENT);
}
