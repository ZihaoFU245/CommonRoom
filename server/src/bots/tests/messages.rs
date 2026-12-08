use super::*;

#[tokio::test]
async fn replies_and_reply_replays_require_worker_read_scope() {
    let (app, worker) = fixture();
    let conversation = conversation(&app);
    let plain = json!({"conversation_id": conversation, "text": "original"});
    let send_only = scoped_worker(&app, "send-only", &[&conversation], &["send"]).await;
    let (status, original) = send(&app, &send_only, "original", plain).await;
    assert_eq!(status, StatusCode::OK, "{original:?}");

    let reply = json!({
        "conversation_id": conversation,
        "text": "reply",
        "reply_to": original["message"]["id"],
    });
    let denied = send(&app, &send_only, "reply", reply.clone()).await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN, "{denied:?}");

    let (status, sent) = send(&app, &worker, "reply", reply.clone()).await;
    assert_eq!(status, StatusCode::OK, "{sent:?}");
    assert_eq!(sent["replayed"], false);
    assert_eq!(sent["message"]["reply"]["text"], "original");

    let denied = send(&app, &send_only, "reply", reply.clone()).await;
    assert_eq!(denied.0, StatusCode::FORBIDDEN, "{denied:?}");
    let (status, replay) = send(&app, &worker, "reply", reply).await;
    assert_eq!(status, StatusCode::OK, "{replay:?}");
    assert_eq!(replay["replayed"], true);
    assert_eq!(replay["message"], sent["message"]);
}

#[tokio::test]
async fn bot_markdown_defaults_on_and_plain_text_remains_explicit() {
    let (app, token) = fixture();
    let id = conversation(&app);
    let input = json!({"conversation_id":id,"text":"**default**"});
    let (status, sent) = send(&app, &token, "markdown-default", input.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sent["message"]["markdown"], true);
    let mut explicit = input;
    explicit["markdown"] = json!(true);
    let (status, replay) = send(&app, &token, "markdown-default", explicit.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replay["replayed"], true);
    explicit["markdown"] = json!(false);
    assert_eq!(
        send(&app, &token, "markdown-default", explicit.clone())
            .await
            .0,
        StatusCode::CONFLICT
    );
    explicit["reply_to"] = sent["message"]["id"].clone();
    let (status, plain) = send(&app, &token, "plain", explicit.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(plain["message"]["markdown"], false);
    explicit.as_object_mut().unwrap().remove("markdown");
    let (status, reply) = send(&app, &token, "markdown-reply", explicit).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["message"]["markdown"], true);
}

#[tokio::test]
async fn keyed_plain_sends_and_replies_are_atomic_literal_and_uniform() {
    let (app, token) = fixture();
    let id = conversation(&app);
    let input = json!({"conversation_id":id,"text":"/rm user admin","markdown":true});
    let (a, b) = tokio::join!(
        send(&app, &token, "send-1", input.clone()),
        send(&app, &token, "send-1", input)
    );
    assert_eq!(a.0, StatusCode::OK);
    assert_eq!(b.0, StatusCode::OK);
    assert_eq!(a.1["message"]["id"], b.1["message"]["id"]);
    assert_ne!(a.1["replayed"], b.1["replayed"]);
    assert_eq!(a.1["message"]["text"], "/rm user admin");
    assert_eq!(a.1["message"]["markdown"], true);
    assert!(app.engine_read().unwrap().data.users.contains_key("admin"));
    let reply = json!({"conversation_id":id,"text":"**answer**","reply_to":a.1["message"]["id"],"markdown":true});
    let (status, result) = send(&app, &token, "reply-1", reply.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["message"]["reply"]["id"], a.1["message"]["id"]);
    assert_eq!(
        send(&app, &token, "reply-1", reply).await.1["replayed"],
        true
    );
    let conflict = send(
        &app,
        &token,
        "send-1",
        json!({"conversation_id":id,"text":"different"}),
    )
    .await;
    assert_eq!(conflict.0, StatusCode::CONFLICT);
    assert_eq!(conflict.1["error"]["code"], "idempotency_conflict");
    let (_, page) = request(
        &app,
        Some(&token),
        "GET",
        &format!("/api/history?conversation_id={id}"),
        json!({}),
    )
    .await;
    assert_eq!(page["messages"].as_array().unwrap().len(), 2);
    assert_eq!(page["view"], "support");
    let seq = result["message"]["sequence"].as_u64().unwrap();
    assert_eq!(
        request(
            &app,
            Some(&token),
            "POST",
            "/api/read",
            json!({"conversation_id":id,"through":seq,"acknowledge_shared_unread":true})
        )
        .await
        .0,
        StatusCode::OK
    );
    let reaction = json!({"conversation_id":id,"message_id":result["message"]["id"],"reaction":"👍","active":true});
    for _ in 0..2 {
        assert_eq!(
            request(
                &app,
                Some(&token),
                "PUT",
                "/api/reactions",
                reaction.clone()
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let (_, page) = request(
        &app,
        Some(&token),
        "GET",
        &format!("/api/history?conversation_id={id}"),
        json!({}),
    )
    .await;
    assert_eq!(page["messages"][1]["reactions"]["👍"], json!(["helper"]));
}

#[tokio::test]
async fn read_cursor_inputs_share_the_budget_across_credentials_and_mutations() {
    let (app, token) = fixture();
    let id = conversation(&app);
    let sequence = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("admin"), Some("support"), "read target")
            .unwrap();
        engine
            .try_snapshot("admin")
            .unwrap()
            .unwrap()
            .rooms
            .iter()
            .find(|room| room.name == "support")
            .unwrap()
            .messages[0]
            .sequence
    };
    for _ in 0..30 {
        assert_eq!(
            request(
                &app,
                Some(&token),
                "POST",
                "/api/read",
                json!({"conversation_id":id,"through":sequence,"acknowledge_shared_unread":true})
            )
            .await
            .0,
            StatusCode::OK
        );
    }
    let second = test_credentials(&mut app.engine().unwrap(), "helper", "second").1;
    for credential in [&token, &second] {
        let blocked = request(
            &app,
            Some(credential),
            "POST",
            "/api/read",
            json!({"conversation_id":id,"through":sequence,"acknowledge_shared_unread":true}),
        )
        .await;
        assert_eq!(blocked.0, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(blocked.1["error"]["code"], "rate_limited");
    }
    let blocked = send(
        &app,
        &second,
        "budget-blocked",
        json!({"conversation_id":id,"text":"must not send"}),
    )
    .await;
    assert_eq!(blocked.0, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn browser_and_bot_history_distinguish_revision_conflicts_from_storage_failures() {
    let (app, token) = fixture();
    app.engine()
        .unwrap()
        .login("browser-history".into(), "admin", "hash", None)
        .unwrap();
    let id = conversation(&app);
    let (store, revision) = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("admin"), Some("support"), "history target")
            .unwrap();
        (
            engine.history_store().clone(),
            engine.data.rooms["support"].revision,
        )
    };
    store
        .read(|db| {
            db.execute_batch("PRAGMA query_only=OFF;")
                .map_err(crate::engine::EngineError::from)?;
            db.execute(
                "UPDATE entities SET revision=?1 WHERE kind='room' AND key='support'",
                [revision + 1],
            )
            .map_err(crate::engine::EngineError::from)?;
            db.execute_batch("PRAGMA query_only=ON;")
                .map_err(crate::engine::EngineError::from)
        })
        .unwrap();
    for (credential, path) in [
        (
            Some(token.as_str()),
            format!("/api/history?conversation_id={id}"),
        ),
        (Some(token.as_str()), "/api/history?view=support".into()),
        (None, "/api/history?view=support".into()),
    ] {
        let response = history_request(&app, credential, &path).await;
        assert_eq!(response.0, StatusCode::CONFLICT);
        let code = if credential.is_some() {
            &response.1["error"]["code"]
        } else {
            &response.1["code"]
        };
        assert_eq!(code, "conflict");
    }
    store
        .read(|db| {
            db.execute_batch("PRAGMA query_only=OFF;")
                .map_err(crate::engine::EngineError::from)?;
            db.execute(
                "UPDATE entities SET revision=?1 WHERE kind='room' AND key='support'",
                [revision],
            )
            .map_err(crate::engine::EngineError::from)?;
            db.execute(
                "UPDATE messages SET json=json_set(json,'$.time','invalid') WHERE conversation=?1",
                [&id],
            )
            .map_err(crate::engine::EngineError::from)?;
            db.execute_batch("PRAGMA query_only=ON;")
                .map_err(crate::engine::EngineError::from)
        })
        .unwrap();
    for (credential, path) in [
        (
            Some(token.as_str()),
            format!("/api/history?conversation_id={id}"),
        ),
        (Some(token.as_str()), "/api/history?view=support".into()),
        (None, "/api/history?view=support".into()),
    ] {
        let response = history_request(&app, credential, &path).await;
        assert_eq!(response.0, StatusCode::SERVICE_UNAVAILABLE);
        let code = if credential.is_some() {
            &response.1["error"]["code"]
        } else {
            &response.1["code"]
        };
        assert_eq!(code, "unavailable");
    }
}

#[tokio::test]
async fn revisions_detect_edits_and_retractions_without_advancing_sequence() {
    let (app, token) = fixture();
    let id = conversation(&app);
    let sent = send(
        &app,
        &token,
        "revision",
        json!({"conversation_id":id,"text":"original"}),
    )
    .await
    .1;
    let path = format!("/api/history?conversation_id={id}");
    let first = request(&app, Some(&token), "GET", &path, json!({})).await.1;
    let revision = first["content_revision"].as_u64().unwrap();
    let message = sent["message"]["id"].as_str().unwrap();
    app.engine()
        .unwrap()
        .execute(None, Some("support"), &format!("/edit {message} edited"))
        .unwrap();
    let edited = request(&app, Some(&token), "GET", &path, json!({})).await.1;
    assert_eq!(
        edited["messages"][0]["sequence"],
        sent["message"]["sequence"]
    );
    assert!(edited["content_revision"].as_u64().unwrap() > revision);
    assert_eq!(
        request(
            &app,
            Some(&token),
            "GET",
            &format!("{path}&content_revision={revision}"),
            json!({})
        )
        .await
        .0,
        StatusCode::CONFLICT
    );
    app.engine()
        .unwrap()
        .execute(None, Some("support"), &format!("/retract {message}"))
        .unwrap();
    let removed = request(&app, Some(&token), "GET", &path, json!({})).await.1;
    assert!(removed["messages"].as_array().unwrap().is_empty());
    assert!(
        removed["content_revision"].as_u64().unwrap()
            > edited["content_revision"].as_u64().unwrap()
    );
}

#[tokio::test]
async fn conversation_creation_uses_existing_grants_and_shared_read_requires_consent() {
    let (app, token) = fixture();
    let room = json!({"kind":"room","name":"created"});
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper @global w:room.create")
        .unwrap();
    assert_eq!(
        request(
            &app,
            Some(&token),
            "POST",
            "/api/bot/conversations",
            room.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper @global /new")
        .unwrap();
    assert_eq!(
        request(&app, Some(&token), "POST", "/api/bot/conversations", room)
            .await
            .0,
        StatusCode::OK
    );
    let direct = json!({"kind":"direct","username":"admin"});
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper @global w:private.create")
        .unwrap();
    assert_eq!(
        request(
            &app,
            Some(&token),
            "POST",
            "/api/bot/conversations",
            direct.clone()
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper @global /tell")
        .unwrap();
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper @global w:message.create")
        .unwrap();
    let created = request(
        &app,
        Some(&token),
        "POST",
        "/api/bot/conversations",
        direct.clone(),
    )
    .await;
    assert_eq!(created.0, StatusCode::OK);
    let repeated = request(&app, Some(&token), "POST", "/api/bot/conversations", direct).await;
    assert_eq!(created.1, repeated.1);
    let id = conversation(&app);
    for consent in [
        json!({"conversation_id":id,"through":0}),
        json!({"conversation_id":id,"through":0,"acknowledge_shared_unread":false}),
    ] {
        assert!(
            request(&app, Some(&token), "POST", "/api/read", consent)
                .await
                .0
                .is_client_error()
        );
    }
}
