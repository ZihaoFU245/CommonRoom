use super::*;
use axum::http::HeaderValue;

async fn raw(
    app: &App,
    method: &str,
    path: &str,
    token: Option<&str>,
    version: Option<&str>,
) -> (StatusCode, HeaderMap, Value) {
    let mut builder = Request::builder().method(method).uri(path);
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(version) = version {
        builder = builder.header("bot-api-version", version);
    }
    let response = web::router(app.clone())
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let headers = response.headers().clone();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, value)
}

#[tokio::test]
async fn version_header_selects_the_contract_on_http_and_socket_upgrades() {
    let (app, token) = fixture();
    for (version, code) in [
        (None, "missing_version"),
        (Some(""), "invalid_version"),
        (Some("v2"), "invalid_version"),
        (Some("2 "), "invalid_version"),
        (Some("1"), "unsupported_version"),
        (Some("3"), "unsupported_version"),
        (Some("999999999999999999999"), "unsupported_version"),
    ] {
        for path in ["/api/me", "/api/bot/schema"] {
            let (status, headers, value) = raw(&app, "GET", path, Some(&token), version).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{path} {version:?}");
            assert_eq!(value["error"]["code"], code, "{path} {version:?}");
            assert_eq!(headers["bot-api-version"], "2");
        }
        // Negotiation also precedes the WebSocket upgrade extractor.
        let (status, headers, value) = raw(&app, "GET", "/ws", Some(&token), version).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "ws {version:?}");
        assert_eq!(value["error"]["code"], code, "ws {version:?}");
        assert_eq!(headers["bot-api-version"], "2");
    }
    let (status, headers, value) = raw(&app, "GET", "/api/me", Some(&token), Some("2")).await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(headers["bot-api-version"], "2");
    assert_eq!(value["credential"]["id"], context(&app, &token).credential);
}

#[tokio::test]
async fn unmatched_machine_paths_use_the_normal_fallback() {
    let (app, token) = fixture();
    let (status, _, _) = raw(&app, "GET", "/api/bot/unknown", Some(&token), Some("2")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = raw(&app, "GET", "/api/machine/unknown", Some(&token), Some("2")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn browser_sessions_keep_their_existing_authentication() {
    let (app, _) = fixture();
    app.engine()
        .unwrap()
        .login("browser-v2".into(), "admin", "hash", None)
        .unwrap();
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/api/me")
                .header(header::COOKIE, "chat_session=browser-v2")
                .header(header::ORIGIN, "http://localhost:5173")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(!response.headers().contains_key("bot-api-version"));
    let value: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(value["kind"], "snapshot");
    assert_eq!(value["credential"], Value::Null);
}

#[tokio::test]
async fn duplicate_version_headers_are_rejected() {
    let (app, token) = fixture();
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/api/me")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header("bot-api-version", HeaderValue::from_static("2"))
                .header("bot-api-version", HeaderValue::from_static("2"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["bot-api-version"], "2");
}

#[tokio::test]
async fn worker_resume_replays_revisions_and_falls_back_to_a_fresh_snapshot()
-> Result<(), &'static str> {
    let (app, token) = fixture();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    headers.insert("bot-api-version", "2".parse().unwrap());
    let context = Context::authenticate(&app, &headers).unwrap();
    for index in 0..20 {
        app.engine()
            .unwrap()
            .execute(Some("admin"), Some("support"), &format!("seed {index}"))
            .unwrap();
    }
    let baseline: Value =
        serde_json::from_str(&crate::web::snapshots::bot_value(&app, &context).unwrap()).unwrap();
    let resume = baseline["resume"].as_str().unwrap().to_owned();
    let id = conversation(&app);
    app.engine()
        .unwrap()
        .execute(Some("admin"), Some("support"), "resume update")
        .unwrap();
    let mut interests = crate::web::transport::Interests::default();
    let mut tails = crate::web::deltas::Tails::default();
    let frames = crate::web::snapshots::resume_bot(
        &app,
        &context,
        resume.clone(),
        &mut interests,
        Some(&mut tails),
    )
    .await
    .unwrap()
    .ok_or("retained resume")?;
    assert!(frames.len() >= 2);
    let delta: Value = serde_json::from_str(&frames[0]).unwrap();
    assert_eq!(delta["kind"], "conversation_delta");
    assert_eq!(delta["id"], id);
    assert_eq!(
        serde_json::from_str::<Value>(frames.last().unwrap()).unwrap()["kind"],
        "resumed"
    );
    assert!(
        crate::web::snapshots::resume_bot(
            &app,
            &context,
            uuid::Uuid::new_v4().to_string(),
            &mut interests,
            None,
        )
        .await
        .unwrap()
        .is_none()
    );
    app.engine()
        .unwrap()
        .execute(
            None,
            None,
            &format!("/bot token rm helper {}", context.credential),
        )
        .unwrap();
    assert!(
        crate::web::snapshots::resume_bot(&app, &context, resume, &mut interests, None,)
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn negotiation_and_fallback_follow_the_configured_base_path() -> Result<(), &'static str> {
    let (mut app, token) = fixture();
    Arc::make_mut(&mut app.config).base_url = "/commonroom/".into();
    let (status, headers, _) =
        raw(&app, "GET", "/commonroom/api/me", Some(&token), Some("2")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["bot-api-version"], "2");
    let (status, headers, value) = raw(&app, "GET", "/commonroom/api/me", Some(&token), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(value["error"]["code"], "missing_version");
    assert_eq!(headers["bot-api-version"], "2");
    let (status, _, _) = raw(
        &app,
        "GET",
        "/commonroom/api/bot/unknown",
        Some(&token),
        Some("2"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = raw(
        &app,
        "GET",
        "/commonroom/api/bot/unknown",
        Some(&token),
        Some("2"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    Ok(())
}

#[tokio::test]
async fn machine_only_routes_negotiate_without_a_credential() {
    let (app, _) = fixture();
    let (status, headers, value) = raw(&app, "GET", "/api/bot/schema", None, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(value["error"]["code"], "missing_version");
    assert_eq!(headers["bot-api-version"], "2");
    let (status, headers, value) = raw(&app, "GET", "/api/bot/schema", None, Some("2")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(value["error"]["code"], "unauthorized");
    assert_eq!(headers["bot-api-version"], "2");
    let (status, headers, _) = raw(&app, "GET", "/api/me", None, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(!headers.contains_key("bot-api-version"));
}

#[tokio::test]
async fn bearer_policy_checks_the_matched_method_and_leaves_unknown_routes_to_fallback() {
    let (mut app, token) = fixture();
    Arc::make_mut(&mut app.config).base_url = "/chat/".into();
    for (method, path, expected) in [
        ("HEAD", "/chat/api/me", StatusCode::OK),
        ("POST", "/chat/api/me", StatusCode::METHOD_NOT_ALLOWED),
        ("GET", "/chat/api/session", StatusCode::UNAUTHORIZED),
        ("POST", "/chat/api/media", StatusCode::METHOD_NOT_ALLOWED),
        ("GET", "/chat/api/avatars-extra", StatusCode::NOT_FOUND),
    ] {
        let (status, _, _) = raw(&app, method, path, Some(&token), Some("2")).await;
        assert_eq!(status, expected, "{method} {path}");
    }
}

#[tokio::test]
async fn shared_display_name_requires_profile_permission_and_honors_room_scope() {
    let (app, _) = fixture();
    let room = conversation(&app);
    let other = app.engine().unwrap().data.rooms["secret"].id.clone();
    app.engine()
        .unwrap()
        .execute(
            None,
            None,
            "/grant helper #support w:account.displayname.own",
        )
        .unwrap();
    let profile = scoped_worker(&app, "display-name", &[&room], &["profile"]).await;
    let read = scoped_worker(&app, "display-name-read", &[&room], &["read"]).await;
    for (token, room, status) in [
        (&read, None, StatusCode::FORBIDDEN),
        (&profile, Some(other), StatusCode::FORBIDDEN),
        (&profile, Some(room), StatusCode::OK),
        (&profile, None, StatusCode::OK),
    ] {
        let actual = request(
            &app,
            Some(token),
            "POST",
            "/api/displayname",
            json!({"value":"Helper Name","room":room}),
        )
        .await;
        assert_eq!(actual.0, status, "{}", actual.1);
    }
}

#[tokio::test]
async fn shared_attachment_list_honors_the_worker_conversation_scope() {
    let (app, _) = fixture();
    let room = conversation(&app);
    app.engine()
        .unwrap()
        .execute(None, None, "/room add helper #secret")
        .unwrap();
    let read = scoped_worker(&app, "attachments", &[&room], &["read"]).await;
    for (view, expected) in [
        ("support", StatusCode::OK),
        ("secret", StatusCode::FORBIDDEN),
    ] {
        let path = format!("/api/media?view={view}");
        let (status, _, value) = raw(&app, "GET", &path, Some(&read), Some("2")).await;
        assert_eq!(status, expected, "{value}");
    }
}
