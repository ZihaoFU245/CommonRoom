use super::*;

#[tokio::test]
async fn unhealthy_unread_metadata_does_not_hide_healthy_bot_conversations() {
    let (app, token) = fixture();
    app.engine()
        .unwrap()
        .execute(None, None, "/grant helper #secret r:message.read")
        .unwrap();
    let id = conversation(&app);
    send(
        &app,
        &token,
        "corrupt",
        json!({"conversation_id":id,"text":"fixture"}),
    )
    .await;
    let store = app.engine_read().unwrap().history_store().clone();
    store
        .read(|db| {
            db.execute_batch(
                "PRAGMA query_only=OFF; UPDATE messages SET sequence=-1; PRAGMA query_only=ON;",
            )
            .map_err(crate::engine::EngineError::from)
        })
        .unwrap();
    let (status, snapshot) = request(&app, Some(&token), "GET", "/api/me", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(snapshot["conversations"].as_array().unwrap().len(), 2);
    let broken = snapshot["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["view"] == "support")
        .unwrap();
    assert!(broken["unread"].is_null());
}

#[test]
fn bot_baselines_share_buffers_but_isolate_credentials_and_recheck_revocation() {
    let (app, secret) = fixture();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {secret}").parse().unwrap(),
    );
    let context = Context::authenticate(&app, &headers).unwrap();
    let first = { crate::web::snapshots::bot_value(&app, &context).unwrap() };
    let again = { crate::web::snapshots::bot_value(&app, &context).unwrap() };
    assert_eq!(first.as_str().as_ptr(), again.as_str().as_ptr());
    app.update_presence(None, Some("admin")).unwrap();
    let after_presence = { crate::web::snapshots::bot_value(&app, &context).unwrap() };
    assert_eq!(first.as_str().as_ptr(), after_presence.as_str().as_ptr());
    let second = test_credentials(&mut app.engine().unwrap(), "helper", "scoped").1;
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {second}").parse().unwrap(),
    );
    let scoped = Context::authenticate(&app, &headers).unwrap();
    let scoped_value = { crate::web::snapshots::bot_value(&app, &scoped).unwrap() };
    let parsed: Value = serde_json::from_str(&scoped_value).unwrap();
    assert_eq!(parsed["credential"]["id"], scoped.credential);
    assert_ne!(parsed["credential"]["id"], context.credential);
    app.engine()
        .unwrap()
        .execute(
            None,
            None,
            &format!("/bot token rm helper {}", scoped.credential),
        )
        .unwrap();
    assert!(crate::web::snapshots::bot_value(&app, &scoped).is_err());
    assert!(crate::web::snapshots::bot_value(&app, &context).is_ok());
}

#[tokio::test]
async fn reconnect_session_check_authenticates_without_building_history() {
    let (app, _) = fixture();
    app.engine()
        .unwrap()
        .login("web".into(), "admin", "hash", None)
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, "chat_session=web".parse().unwrap());
    headers.insert(header::ORIGIN, "http://localhost:5173".parse().unwrap());
    let before = app.engine_read().unwrap().history_store().stats().unwrap();
    assert!(
        web::auth::session_status(State(app.clone()), headers.clone())
            .await
            .is_ok()
    );
    let after = app.engine_read().unwrap().history_store().stats().unwrap();
    assert_eq!(
        after["pools"]["operations"]["history_reads"],
        before["pools"]["operations"]["history_reads"]
    );
    // Pool idle counts change when asynchronous lease returns finish; elapsed
    // uptime also says nothing about whether authentication built history.
    let cache_stats = |mut stats: Value| {
        let stats = stats.as_object_mut().unwrap();
        stats.remove("pools");
        stats.remove("uptime_seconds");
        stats.clone()
    };
    assert_eq!(cache_stats(after), cache_stats(before));
    app.engine().unwrap().logout("web").unwrap();
    assert_eq!(
        web::auth::session_status(State(app), headers)
            .await
            .unwrap_err()
            .status,
        StatusCode::UNAUTHORIZED
    );
}

#[test]
fn socket_batches_preserve_live_credential_scopes_and_skip_unrelated_events() {
    let (app, secret) = fixture();
    let visible = conversation(&app);
    let hidden = app.engine_read().unwrap().data.rooms["secret"].id.clone();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {secret}").parse().unwrap(),
    );
    let context = Context::authenticate(&app, &headers).unwrap();
    let changes = [
        crate::web::Change::Conversation(visible.clone()),
        crate::web::Change::Conversation(hidden),
        crate::web::Change::Read("other".into()),
        crate::web::Change::Account("other".into()),
        crate::web::Change::Presence,
        crate::web::Change::BotCommands(visible.clone()),
        crate::web::Change::Avatar("other".into()),
    ];
    let (_, frames) = crate::bots::socket::render_changes(&app, &context, &changes).unwrap();
    assert_eq!(frames.len(), 2);
    assert_eq!(
        serde_json::from_str::<Value>(&frames[0]).unwrap()["id"],
        visible
    );
    assert_eq!(
        serde_json::from_str::<Value>(&frames[1]).unwrap()["kind"],
        "presence"
    );
    let issuer_context = {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {}", issuer(&app)).parse().unwrap(),
        );
        Context::from_headers(&app.engine_read().unwrap(), &headers).unwrap()
    };
    let scoped = app
        .engine()
        .unwrap()
        .issue_bot_credential(
            &issuer_context,
            crate::bots::models::CredentialInput {
                label: "batch-send-only".into(),
                expires: crate::bots::now() + 100,
                conversations: Some([visible.clone()].into()),
                operations: ["send".into()].into(),
                replace: None,
            },
        )
        .unwrap();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {}", scoped["token"].as_str().unwrap())
            .parse()
            .unwrap(),
    );
    let context = Context::authenticate(&app, &headers).unwrap();
    assert!(
        crate::bots::socket::render_changes(&app, &context, &changes)
            .unwrap()
            .1
            .is_empty()
    );
    app.engine()
        .unwrap()
        .execute(
            None,
            None,
            &format!("/bot token rm helper {}", context.credential),
        )
        .unwrap();
    assert_eq!(
        crate::bots::socket::render_changes(
            &app,
            &context,
            &[crate::web::Change::Conversation(visible)]
        )
        .unwrap_err()
        .code,
        Code::Unauthorized
    );
}
