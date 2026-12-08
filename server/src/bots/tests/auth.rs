use super::*;

#[tokio::test]
async fn profile_is_bearer_only_scoped_and_has_no_legacy_command_transport() {
    let (app, token) = fixture();
    assert_eq!(
        request(&app, None, "GET", "/api/me", json!({})).await.0,
        StatusCode::FORBIDDEN
    );
    let (status, snapshot) = request(&app, Some(&token), "GET", "/api/me", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(snapshot["account"]["username"], "helper");
    assert_eq!(snapshot["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["conversations"][0]["id"], conversation(&app));
    assert_eq!(snapshot["conversations"][0]["permissions"]["reply"], true);
    assert!(snapshot["rooms"].is_array());
    for path in ["/api/bot/me", "/api/bot/ws"] {
        assert_eq!(
            request(&app, Some(&token), "GET", path, json!({})).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            request(
                &app,
                Some(&token),
                "POST",
                path,
                json!({"command":"/whoami"})
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
    }
    let (_, schema) = request(&app, Some(&token), "GET", "/api/bot/schema", json!({})).await;
    assert_eq!(schema["$id"], "urn:commonroom:bot-api:v2");
    assert!(schema["definitions"]["ServerFrame"].is_object());
}

#[tokio::test]
async fn typed_errors_distinguish_permissions_missing_records_and_failed_storage() {
    let (app, token) = fixture();
    let id = conversation(&app);
    let foreign = app.engine_read().unwrap().data.rooms["secret"].id.clone();
    for (view, expected) in [(foreign.as_str(), "forbidden"), ("missing", "not_found")] {
        let (_, body) = request(
            &app,
            Some(&token),
            "POST",
            "/api/read",
            json!({"conversation_id":view,"through":1,"acknowledge_shared_unread":true}),
        )
        .await;
        assert_eq!(body["error"]["code"], expected);
    }
    let sent = send(
        &app,
        &token,
        "a",
        json!({"conversation_id":id,"text":"question"}),
    )
    .await
    .1;
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke helper #support /reply")
        .unwrap();
    let denied = send(
        &app,
        &token,
        "b",
        json!({"conversation_id":id,"text":"answer","reply_to":sent["message"]["id"]}),
    )
    .await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN);
    app.engine()
        .unwrap()
        .execute(
            None,
            Some("support"),
            &format!("/retract {}", sent["message"]["id"].as_str().unwrap()),
        )
        .unwrap();
    let gone = send(
        &app,
        &token,
        "a",
        json!({"conversation_id":id,"text":"question"}),
    )
    .await;
    assert_eq!(gone.0, StatusCode::GONE);
    assert_eq!(gone.1["error"]["code"], "message_gone");
    app.stopping
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let unavailable = request(&app, Some(&token), "GET", "/api/me", json!({})).await;
    assert_eq!(unavailable.0, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(unavailable.1["error"]["code"], "unavailable");
}

#[tokio::test]
async fn extractor_limits_throttling_and_production_ingress_obey_the_contract() {
    use axum::extract::ConnectInfo;
    use std::net::SocketAddr;
    let (mut app, token) = fixture();
    let id = conversation(&app);
    for (method, path, body, code) in [
        (
            "GET",
            "/api/history?conversation_id=x&after=-1",
            json!({}),
            "invalid_request",
        ),
        (
            "POST",
            "/api/messages",
            json!({"conversation_id":id,"text":"x","view":"support"}),
            "invalid_request",
        ),
        (
            "POST",
            "/api/messages",
            json!({"conversation_id":id,"text":"x".repeat(crate::limits::BOT_TEXT_BODY_BYTES)}),
            "payload_too_large",
        ),
        ("POST", "/api/me", json!({}), "method_not_allowed"),
    ] {
        let (_, result) = request(&app, Some(&token), method, path, body).await;
        assert_eq!(result["error"]["code"], code);
    }
    for key in ["", "with spaces", &"x".repeat(129)] {
        assert_eq!(
            send(&app, &token, key, json!({"conversation_id":id,"text":"x"}))
                .await
                .1["error"]["code"],
            "invalid_request"
        );
    }
    assert_eq!(
        send(
            &app,
            &token,
            "unicode",
            json!({"conversation_id":id,"text":"🙂".repeat(4000)})
        )
        .await
        .0,
        StatusCode::OK
    );
    for n in 1..30 {
        assert_eq!(
            send(
                &app,
                &token,
                &format!("key-{n}"),
                json!({"conversation_id":id,"text":"x"})
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/messages")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header("bot-api-version", "2")
                .header("idempotency-key", "full")
                .body(Body::from(
                    json!({"conversation_id":id,"text":"x"}).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers()["retry-after"], "10");
    app.config = Arc::new(Config {
        production: true,
        direct_bot_http: true,
        base_url: "/commonroom/".into(),
        origins: vec!["https://chat.example.com".into()],
        ..Config::default()
    });
    for (peer, path, forwarded, status) in [
        (
            "127.0.0.1:4000",
            "/commonroom/api/me",
            false,
            StatusCode::OK,
        ),
        (
            "127.0.0.2:4000",
            "/commonroom/api/me",
            true,
            StatusCode::FORBIDDEN,
        ),
        (
            "127.0.0.1:4000",
            "/commonroom/api/bot/me",
            true,
            StatusCode::NOT_FOUND,
        ),
        (
            "127.0.0.1:4000",
            "/commonroom/api/bot/me",
            false,
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let mut builder = Request::builder()
            .uri(path)
            .extension(ConnectInfo(peer.parse::<SocketAddr>().unwrap()))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header("bot-api-version", "2");
        if forwarded {
            builder = builder.header("x-forwarded-proto", "https");
        }
        assert_eq!(
            web::router(app.clone())
                .oneshot(builder.body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status(),
            status
        );
    }
}

#[tokio::test]
async fn escaped_bot_text_uses_unicode_limits() {
    let (app, token) = fixture();
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper admin")
        .unwrap();
    let id = conversation(&app);
    let emoji = r"\ud83d\ude42".repeat(crate::limits::MAX_MESSAGE_CHARS);
    let padding =
        crate::limits::MAX_COMMAND_CHARS - crate::limits::MAX_MESSAGE_CHARS - "/tell admin".len();
    let command = format!("/tell admin{}{emoji}", r"\u0020".repeat(padding));
    let router = web::router(app.clone());
    for (path, body, status, message) in [
        (
            "api/messages",
            format!(r#"{{"conversation_id":"{id}","text":"{emoji}"}}"#),
            StatusCode::OK,
            None,
        ),
        (
            "api/bot/commands",
            format!(r#"{{"conversation_id":"{id}","command":"{command}"}}"#),
            StatusCode::OK,
            None,
        ),
        (
            "api/messages",
            format!(r#"{{"conversation_id":"{id}","text":"{emoji}x"}}"#),
            StatusCode::BAD_REQUEST,
            Some("Messages support 1–4000 characters."),
        ),
        (
            "api/bot/commands",
            format!(r#"{{"conversation_id":"{id}","command":"{command}x"}}"#),
            StatusCode::BAD_REQUEST,
            Some(crate::limits::COMMAND_TOO_LONG),
        ),
    ] {
        let response = router
            .clone()
            .oneshot(
                Request::post(format!("/{path}"))
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header("bot-api-version", "2")
                    .header("idempotency-key", uuid::Uuid::new_v4().to_string())
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        let actual = response.status();
        let body = to_bytes(response.into_body(), 65536).await.unwrap();
        let result: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(actual, status, "{result}");
        if let Some(message) = message {
            assert_eq!(result["error"]["message"], message);
        }
    }
}

#[tokio::test]
async fn authentication_tracks_stable_accounts_through_rename_and_rejects_cookie_fallback() {
    let (app, token) = fixture();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    let account = authenticate(&app, &headers).unwrap();
    app.engine()
        .unwrap()
        .execute(None, None, "/rename helper renamed")
        .unwrap();
    assert_eq!(
        account.user(&app.engine_read().unwrap()).unwrap(),
        "renamed"
    );
    let snapshot = request(&app, Some(&token), "GET", "/api/me", json!({}))
        .await
        .1;
    assert_eq!(snapshot["account"]["id"], account.account);
    assert_eq!(snapshot["account"]["username"], "renamed");
    let hash = app.engine_read().unwrap().data.users["renamed"]
        .hash
        .clone();
    app.engine()
        .unwrap()
        .login("cookie".into(), "renamed", &hash, None)
        .unwrap();
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/api/me")
                .header(header::COOKIE, "chat_session=cookie")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    headers.append(header::AUTHORIZATION, "Bearer invalid".parse().unwrap());
    assert!(authenticate(&app, &headers).is_err());
}

#[tokio::test]
async fn restricted_credentials_are_scoped_expiring_and_cannot_escape_scope() {
    let (app, _token) = fixture();
    let id = conversation(&app);
    let expires = crate::bots::now() + 300;
    let mut changes = app.changes.subscribe();
    let issued = request(
        &app,
        Some(&issuer(&app)),
        "POST",
        "/api/bot/credentials",
        json!({"label":"reader","expires":expires,"conversations":[id],"operations":["read"]}),
    )
    .await;
    assert_eq!(issued.0, StatusCode::OK);
    let change = changes.try_recv().unwrap();
    let notice = match change {
        crate::web::Change::Metadata(notice) => Some(notice),
        _ => None,
    }
    .unwrap();
    assert!(notice.targets(app.engine_read().unwrap().account_id("helper").unwrap()));
    assert!(notice.catalogues().any(|conversation| conversation == &id));
    let restricted = issued.1["token"].as_str().unwrap();
    let snapshot = request(&app, Some(restricted), "GET", "/api/me", json!({}))
        .await
        .1;
    assert_eq!(snapshot["credential"]["expires"], expires);
    assert_eq!(snapshot["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["conversations"][0]["permissions"]["send"], false);
    assert_eq!(
        send(
            &app,
            restricted,
            "denied",
            json!({"conversation_id":id,"text":"no"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&app, Some(restricted), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        request(
            &app,
            Some(restricted),
            "POST",
            "/api/bot/credentials",
            json!({"label":"escape","expires":expires,"conversations":[id],"operations":["send"]})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    {
        let mut engine = app.engine().unwrap();
        engine
            .execute(None, None, "/rename helper renamed")
            .unwrap();
        engine
            .execute(None, None, "/rename room support renamed_room")
            .unwrap();
    }
    let snapshot = request(&app, Some(restricted), "GET", "/api/me", json!({}))
        .await
        .1;
    assert_eq!(snapshot["account"]["username"], "renamed");
    assert_eq!(snapshot["conversations"][0]["id"], id);
    let account = app.engine_read().unwrap().data.users["renamed"].id.clone();
    app.engine()
        .unwrap()
        .data
        .bots
        .get_mut(&account)
        .unwrap()
        .tokens
        .get_mut(issued.1["id"].as_str().unwrap())
        .unwrap()
        .expires = Some(crate::bots::now());
    assert_eq!(
        request(&app, Some(restricted), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn account_admission_uses_the_typed_bot_rate_limit_contract() {
    let (app, secret) = fixture();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {secret}").parse().unwrap(),
    );
    let context = crate::bots::auth::Context::authenticate(&app, &headers).unwrap();
    let leases: Vec<_> = (0..8)
        .map(|_| app.admission.http(context.account.clone()).unwrap())
        .collect();
    let (status, value) = request(&app, Some(&secret), "GET", "/api/me", json!({})).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(value["error"]["code"], "rate_limited");
    assert_eq!(value["error"]["retryable"], true);
    drop(leases);
    assert_eq!(
        request(&app, Some(&secret), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn production_direct_bot_http_requires_explicit_opt_in_and_never_accepts_forwarded_http() {
    use axum::extract::ConnectInfo;
    let (mut app, token) = fixture();
    for (enabled, proto, status) in [
        (false, None, StatusCode::BAD_REQUEST),
        (true, None, StatusCode::OK),
        (true, Some("http"), StatusCode::BAD_REQUEST),
        (false, Some("https"), StatusCode::OK),
    ] {
        app.config = Arc::new(Config {
            production: true,
            direct_bot_http: enabled,
            origins: vec!["https://chat.example.com".into()],
            ..Config::default()
        });
        let mut builder = Request::builder()
            .uri("/api/me")
            .extension(ConnectInfo(
                "127.0.0.1:1234".parse::<std::net::SocketAddr>().unwrap(),
            ))
            .header(header::AUTHORIZATION, format!("Bearer {token}"))
            .header("bot-api-version", "2");
        if let Some(proto) = proto {
            builder = builder.header("x-forwarded-proto", proto);
        }
        let response = web::router(app.clone())
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    }
}
