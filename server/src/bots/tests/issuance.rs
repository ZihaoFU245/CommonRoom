use super::*;

#[tokio::test]
async fn credential_issuance_reclaims_expired_workers_at_capacity() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite3");
    let (app, worker) = fixture_with_engine(Engine::open(&path).unwrap());
    let issuer = issuer(&app);
    let conversation = conversation(&app);
    let account = app.engine_read().unwrap().data.users["helper"].id.clone();
    for index in 0..6 {
        scoped_worker(
            &app,
            &format!("rotation-{index}"),
            &[&conversation],
            &["read"],
        )
        .await;
    }
    let body = |label: &str| {
        json!({
            "label": label, "expires": crate::bots::now() + 600,
            "conversations": [&conversation], "operations": ["read"],
        })
    };
    let issue = |input| request(&app, Some(&issuer), "POST", "/api/bot/credentials", input);
    assert_eq!(issue(body("overflow")).await.0, StatusCode::BAD_REQUEST);

    let expired = {
        let mut engine = app.engine().unwrap();
        let registration = engine.data.bots.get_mut(&account).unwrap();
        registration
            .tokens
            .iter_mut()
            .filter(|(_, credential)| credential.label.starts_with("rotation-"))
            .map(|(id, credential)| {
                credential.expires = Some(crate::bots::now());
                id.clone()
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(expired.len(), 6);
    assert_eq!(issue(body("test")).await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        app.engine_read().unwrap().data.bots[&account].tokens.len(),
        8
    );

    let (status, replacement) = issue(body("rotation-0")).await;
    assert_eq!(status, StatusCode::OK, "{replacement}");
    for secret in [worker.as_str(), replacement["token"].as_str().unwrap()] {
        assert_eq!(
            request(&app, Some(secret), "GET", "/api/me", json!({}))
                .await
                .0,
            StatusCode::OK
        );
    }
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    let tokens = &reopened.data.bots[&account].tokens;
    assert_eq!(tokens.len(), 3);
    assert!(expired.iter().all(|id| !tokens.contains_key(id)));
    assert!(tokens.contains_key(replacement["id"].as_str().unwrap()));
}

#[test]
fn issuer_creation_can_reuse_an_expired_worker_label() {
    let (app, _) = fixture();
    let mut engine = app.engine().unwrap();
    let account = engine.data.users["helper"].id.clone();
    let tokens = &mut engine.data.bots.get_mut(&account).unwrap().tokens;
    let (id, worker) = tokens.iter_mut().find(|(_, c)| c.label == "test").unwrap();
    let id = id.clone();
    worker.expires = Some(crate::bots::now());

    engine
        .execute(None, None, "/bot token new helper test")
        .unwrap();
    let tokens = &engine.data.bots[&account].tokens;
    assert!(!tokens.contains_key(&id));
    assert!(tokens.values().any(|credential| {
        credential.label == "test" && credential.kind == models::CredentialKind::Issuer
    }));
}

#[tokio::test]
async fn issuer_only_mints_workers_and_checks_live_account_permissions() {
    let (app, worker) = fixture();
    let issuer = issuer(&app);
    let id = conversation(&app);
    let expires = crate::bots::now() + 600;
    for (method, path, body) in [
        ("GET", "/api/me", json!({})),
        ("GET", "/api/bot/schema", json!({})),
        ("GET", "/ws", json!({})),
        ("GET", "/api/bot/commands", json!({})),
        (
            "POST",
            "/api/messages",
            json!({"conversation_id":id,"text":"denied"}),
        ),
        (
            "POST",
            "/api/bot/conversations",
            json!({"kind":"room","name":"denied"}),
        ),
    ] {
        let response = request(&app, Some(&issuer), method, path, body).await;
        assert!(response.0.is_client_error(), "{path}: {response:?}");
    }
    let before = app.engine_read().unwrap().data.bots.clone();
    for body in [
        json!({"label":"denied-upload","expires":expires,"conversations":[id],"operations":["read","send","media_upload"]}),
        json!({"label":"denied-create","expires":expires,"conversations":null,"operations":["create"]}),
        json!({"label":"denied-scope","expires":expires,"conversations":[app.engine_read().unwrap().data.rooms["secret"].id],"operations":["read"]}),
    ] {
        let result = request(&app, Some(&issuer), "POST", "/api/bot/credentials", body).await;
        assert_eq!(result.0, StatusCode::FORBIDDEN, "{result:?}");
    }
    assert!(app.engine_read().unwrap().data.bots == before);
    for body in [
        json!({"label":"missing-expiry","conversations":[id],"operations":["read"]}),
        json!({"label":"missing-scope","expires":expires,"operations":["read"]}),
        json!({"label":"past","expires":crate::bots::now(),"conversations":[id],"operations":["read"]}),
        // The server validates against its own clock after the request is scheduled.
        json!({"label":"too-long","expires":crate::bots::now()+2*86400,"conversations":[id],"operations":["read"]}),
        json!({"label":"empty-ops","expires":expires,"conversations":[id],"operations":[]}),
    ] {
        let label = body["label"].clone();
        let (status, _) = request(&app, Some(&issuer), "POST", "/api/bot/credentials", body).await;
        assert!(status.is_client_error(), "{label}: {status}");
    }
    let body = json!({"label":"account-worker","expires":expires,"conversations":null,"operations":["read","send"]});
    assert_eq!(
        request(
            &app,
            Some(&worker),
            "POST",
            "/api/bot/credentials",
            body.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let issued = request(&app, Some(&issuer), "POST", "/api/bot/credentials", body).await;
    assert_eq!(issued.0, StatusCode::OK, "{issued:?}");
    assert_eq!(issued.1["expires"], expires);
    let token = issued.1["token"].as_str().unwrap();
    assert_eq!(
        request(&app, Some(token), "GET", "/api/me", json!({}))
            .await
            .1["credential"]["kind"],
        "worker"
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/bot rm helper @global")
        .unwrap();
    assert!(app.engine_read().unwrap().data.bots.is_empty());
    for secret in [&issuer, &worker, token] {
        assert_eq!(request(&app, Some(secret), "POST", "/api/bot/credentials", json!({"label":"deleted","expires":expires,"conversations":null,"operations":["read"]})).await.0, StatusCode::UNAUTHORIZED);
    }
}

#[tokio::test]
async fn issuer_clear_revokes_only_its_workers_and_persists_the_result() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite3");
    let (app, worker) = fixture_with_engine(Engine::open(&path).unwrap());
    let issuer = issuer(&app);
    let id = conversation(&app);
    let account = app.engine_read().unwrap().data.users["helper"].id.clone();
    let second = scoped_worker(&app, "second", &[&id], &["read"]).await;
    scoped_worker(&app, "expired", &[&id], &["read"]).await;
    let (backup_issuer, other_worker, revoked) = {
        let mut engine = app.engine().unwrap();
        let backup = engine
            .execute(None, None, "/bot token new helper backup-issuer")
            .unwrap();
        engine
            .execute(None, None, "/bot new other #support")
            .unwrap();
        let (_, other_worker) = test_credentials(&mut engine, "other", "other");
        let tokens = &mut engine.data.bots.get_mut(&account).unwrap().tokens;
        tokens
            .values_mut()
            .find(|token| token.label == "expired")
            .unwrap()
            .expires = Some(crate::bots::now());
        let revoked: Vec<_> = tokens
            .iter()
            .filter(|(_, token)| token.kind == models::CredentialKind::Worker)
            .map(|(id, _)| id.clone())
            .collect();
        (
            backup.lines().last().unwrap().to_owned(),
            other_worker,
            revoked,
        )
    };

    let clear = |secret| {
        request_body(
            &app,
            secret,
            "DELETE",
            "/api/bot/credentials",
            Body::empty(),
        )
    };
    let missing_version = clear(None).await;
    assert_eq!(missing_version.0, StatusCode::BAD_REQUEST);
    assert_eq!(missing_version.1["error"]["code"], "missing_version");
    assert_eq!(clear(Some("invalid")).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(clear(Some(&worker)).await.0, StatusCode::FORBIDDEN);
    assert_eq!(
        request_body(
            &app,
            Some(&issuer),
            "DELETE",
            "/api/bot/credentials",
            Body::from(r#"{"id":"one"}"#)
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        request(&app, Some(&worker), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );

    assert_eq!(
        clear(Some(&issuer)).await,
        (StatusCode::OK, json!({"revoked":revoked}))
    );
    for secret in [&worker, &second] {
        assert_eq!(
            request(&app, Some(secret), "GET", "/api/me", json!({}))
                .await
                .0,
            StatusCode::UNAUTHORIZED
        );
    }
    assert_eq!(
        request(&app, Some(&other_worker), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );

    let (status, issued) = request(
        &app,
        Some(&backup_issuer),
        "POST",
        "/api/bot/credentials",
        json!({
            "label": "replacement", "expires": crate::bots::now() + 600,
            "conversations": [&id], "operations": ["read"],
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{issued}");
    let replacement = issued["id"].as_str().unwrap();
    assert_eq!(
        clear(Some(&issuer)).await,
        (StatusCode::OK, json!({"revoked":[replacement]}))
    );
    let revision = app.engine_read().unwrap().metadata_clock().current();
    assert_eq!(
        clear(Some(&issuer)).await,
        (StatusCode::OK, json!({"revoked":[]}))
    );
    assert_eq!(
        app.engine_read().unwrap().metadata_clock().current(),
        revision
    );

    drop(app);
    let reopened = Engine::open(&path).unwrap();
    let tokens = &reopened.data.bots[&account].tokens;
    assert_eq!(tokens.len(), 2);
    assert!(
        tokens
            .values()
            .all(|credential| credential.kind == models::CredentialKind::Issuer)
    );
}

#[tokio::test]
async fn issuer_clear_serializes_with_worker_issuance() {
    let (app, worker) = fixture();
    let issuer = issuer(&app);
    let existing = context(&app, &worker).credential;
    let (cleared, issued) = tokio::join!(
        request_body(
            &app,
            Some(&issuer),
            "DELETE",
            "/api/bot/credentials",
            Body::empty()
        ),
        request(
            &app,
            Some(&issuer),
            "POST",
            "/api/bot/credentials",
            json!({
                "label": "concurrent", "expires": crate::bots::now() + 600,
                "conversations": [conversation(&app)], "operations": ["read"],
            })
        ),
    );
    assert_eq!(cleared.0, StatusCode::OK, "{cleared:?}");
    assert_eq!(issued.0, StatusCode::OK, "{issued:?}");
    let revoked = cleared.1["revoked"].as_array().unwrap();
    assert!(revoked.contains(&json!(existing)));
    let new_was_revoked = revoked.contains(&issued.1["id"]);
    let replacement = issued.1["token"].as_str().unwrap();
    assert_eq!(
        request(&app, Some(replacement), "GET", "/api/me", json!({}))
            .await
            .0,
        if new_was_revoked {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::OK
        },
    );
}

#[tokio::test]
async fn issuer_capabilities_single_revoke_and_atomic_replace_at_capacity() {
    let (app, worker) = fixture();
    let issuer = issuer(&app);
    let issuer_id = {
        let engine = app.engine_read().unwrap();
        let account = &engine.data.users["helper"].id;
        engine.data.bots[account]
            .tokens
            .iter()
            .find(|(_, c)| c.kind == models::CredentialKind::Issuer)
            .map(|(id, _)| id.clone())
            .unwrap()
    };

    // Workers cannot read capabilities or revoke credentials.
    assert_eq!(
        request(
            &app,
            Some(&worker),
            "GET",
            "/api/bot/credentials/capabilities",
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let worker_id = context(&app, &worker).credential;
    assert_eq!(
        request_body(
            &app,
            Some(&worker),
            "DELETE",
            &format!("/api/bot/credentials/{worker_id}"),
            Body::empty()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );

    // Issuer sees account-wide permitted operations and current active slot count.
    let (status, caps) = request(
        &app,
        Some(&issuer),
        "GET",
        "/api/bot/credentials/capabilities",
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{caps}");
    let ops: Vec<&str> = caps["operations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(ops.contains(&"read"));
    assert!(ops.contains(&"send"));
    assert!(ops.contains(&"profile"));
    assert!(ops.contains(&"library"));
    assert!(!ops.contains(&"media_upload"));
    assert!(!ops.contains(&"create"));
    assert_eq!(caps["credentials"], json!({"used": 2, "limit": 8}));

    // Fill remaining 6 slots so the account sits at 8/8 capacity.
    let expires = crate::bots::now() + 600;
    let mut extra_ids = Vec::new();
    for index in 0..6 {
        let (status, issued) = request(
            &app,
            Some(&issuer),
            "POST",
            "/api/bot/credentials",
            json!({
                "label": format!("slot-{index}"),
                "expires": expires,
                "conversations": null,
                "operations": ["read"],
            }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{issued}");
        extra_ids.push(issued["id"].as_str().unwrap().to_owned());
    }

    // Cannot revoke an issuer token or a missing ID.
    assert_eq!(
        request_body(
            &app,
            Some(&issuer),
            "DELETE",
            &format!("/api/bot/credentials/{issuer_id}"),
            Body::empty()
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );

    // Atomic replacement succeeds at 8/8 capacity and can even reuse the old label.
    let target_id = extra_ids[0].clone();
    let (status, rotated) = request(
        &app,
        Some(&issuer),
        "POST",
        "/api/bot/credentials",
        json!({
            "label": "slot-0",
            "expires": expires + 60,
            "conversations": null,
            "operations": ["read", "send"],
            "replace": target_id,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rotated}");
    let rotated_id = rotated["id"].as_str().unwrap().to_owned();
    let rotated_token = rotated["token"].as_str().unwrap().to_owned();
    assert_ne!(rotated_id, target_id);
    assert_eq!(
        request(&app, Some(&rotated_token), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );

    // Revoking one worker leaves other workers untouched.
    let (status, revoked) = request_body(
        &app,
        Some(&issuer),
        "DELETE",
        &format!("/api/bot/credentials/{rotated_id}"),
        Body::empty(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{revoked}");
    assert_eq!(revoked, json!({"ok": true}));
    assert_eq!(
        request(&app, Some(&rotated_token), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        request(&app, Some(&worker), "GET", "/api/me", json!({}))
            .await
            .0,
        StatusCode::OK
    );
}
