use super::*;
use crate::bots::{
    auth::Context,
    discovery::{Command, Control, Runtime},
};
fn catalogue() -> Vec<Command> {
    vec![Command {
        name: "/model".into(),
        usage: "/model".into(),
        description: "Display model settings".into(),
        subcommands: Vec::new(),
        operator_only: false,
    }]
}

#[tokio::test]
async fn failed_discovery_refresh_preserves_registration_and_catalogue() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    let conversation = publish(&app, &context, &mut runtime);
    app.stopping
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert!(runtime.apply(&app, &context, None).await.is_err());
    assert!(
        runtime.active(),
        "failed verification must retain the socket lease"
    );
    app.stopping
        .store(false, std::sync::atomic::Ordering::SeqCst);
    runtime.apply(&app, &context, None).await.unwrap();
    assert_eq!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn rejected_catalogue_can_be_corrected_using_the_same_request() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    runtime.control(&app, &context, Control::Ready).unwrap();
    let query = runtime.next().unwrap();
    let id = query["id"].as_str().unwrap().to_owned();
    let mut invalid = catalogue();
    invalid[0].name = "invalid".into();
    assert!(
        runtime
            .control(
                &app,
                &context,
                Control::Response {
                    id: id.clone(),
                    commands: invalid,
                }
            )
            .is_err()
    );
    assert!(
        runtime
            .control(
                &app,
                &context,
                Control::Response {
                    id,
                    commands: catalogue(),
                }
            )
            .is_ok()
    );
}
fn publish(app: &App, context: &Context, runtime: &mut Runtime) -> String {
    runtime.control(app, context, Control::Ready).unwrap();
    let request = runtime.next().unwrap();
    let id = request["id"].as_str().unwrap().to_owned();
    let conversation = request["conversation_id"].as_str().unwrap().to_owned();
    runtime
        .control(
            app,
            context,
            Control::Response {
                id,
                commands: catalogue(),
            },
        )
        .unwrap();
    conversation
}
#[test]
fn catalogue_lifecycle_is_session_owned_and_rechecks_credentials_and_members() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    let conversation = publish(&app, &context, &mut runtime);
    let visible = app
        .bot_runtimes
        .commands
        .visible(&app.engine_read().unwrap(), "admin", &conversation)
        .unwrap();
    assert_eq!(visible[0]["username"], "helper");
    assert_eq!(visible[0]["commands"][0]["name"], "/model");
    assert!(
        Runtime::default()
            .control(&app, &context, Control::Ready)
            .is_err()
    );
    runtime.control(&app, &context, Control::Ready).unwrap();
    assert!(
        runtime.next().is_none(),
        "repeated registration does not requery"
    );
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("reader", "hash".into(), false, false)
            .unwrap();
        engine
            .execute(None, None, "/grant reader #support r:message.read")
            .unwrap();
        engine
            .execute(None, None, "/grant reader #support w:message.create")
            .unwrap();
        assert!(
            app.bot_runtimes
                .commands
                .visible(&engine, "reader", &conversation)
                .unwrap()
                .is_empty(),
            "member-list privacy is preserved"
        );
        let token_id = context.credential.clone();
        engine
            .execute(None, None, &format!("/bot token rm helper {token_id}"))
            .unwrap();
        assert!(
            app.bot_runtimes
                .commands
                .visible(&engine, "admin", &conversation)
                .unwrap()
                .is_empty(),
            "revocation hides cached data before socket teardown"
        );
    }
    drop(runtime);
    assert!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .is_empty()
    );
}
#[test]
fn changed_catalogues_cancel_old_requests_and_responses_cannot_inject_targets() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    let conversation = publish(&app, &context, &mut runtime);
    runtime.control(&app, &context, Control::Changed).unwrap();
    assert!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .is_empty()
    );
    let stale = runtime.next().unwrap()["id"].as_str().unwrap().to_owned();
    runtime.control(&app, &context, Control::Changed).unwrap();
    assert!(
        runtime
            .control(
                &app,
                &context,
                Control::Response {
                    id: stale,
                    commands: catalogue(),
                }
            )
            .is_err()
    );
    assert!(
        runtime
            .control(
                &app,
                &context,
                Control::Response {
                    id: "unsolicited".into(),
                    commands: catalogue(),
                }
            )
            .is_err()
    );
    assert!(
        serde_json::from_value::<Control>(
            json!({"kind":"commands_response","id":"x","conversation_id":"secret","commands":[]})
        )
        .is_err()
    );
}
#[test]
fn command_catalogues_enforce_names_usage_duplicates_and_byte_limits() {
    use crate::bots::discovery::validate;
    assert!(validate(&catalogue()).is_ok());
    assert!(validate(&[]).is_ok());
    assert!(validate(&[catalogue(), catalogue()].concat()).is_err());
    assert!(validate(&vec![catalogue()[0].clone(); 65]).is_err());
    for command in [
        Command {
            name: "/Bad".into(),
            ..catalogue().remove(0)
        },
        Command {
            usage: "/other".into(),
            ..catalogue().remove(0)
        },
        Command {
            description: "line\nbreak".into(),
            ..catalogue().remove(0)
        },
        Command {
            description: "字".repeat(200),
            ..catalogue().remove(0)
        },
    ] {
        assert!(validate(&[command]).is_err());
    }
}
#[test]
fn subcommands_validate_full_paths_depth_siblings_and_total_nodes() {
    use crate::bots::discovery::validate;
    let command: Command = serde_json::from_value(json!({
        "name":"/history", "usage":"/history [mode]", "description":"Read history",
        "subcommands":[{"name":"before", "usage":"/history before <sequence>", "description":"Older messages"}]
    })).unwrap();
    assert!(validate(std::slice::from_ref(&command)).is_ok());
    let mut invalid = command.clone();
    invalid.subcommands.push(invalid.subcommands[0].clone());
    assert!(validate(&[invalid]).is_err());
    for (name, usage) in [
        ("/before", "/history /before"),
        ("before", "/other before"),
        ("Before", "/history Before"),
    ] {
        let mut invalid = command.clone();
        invalid.subcommands[0].name = name.into();
        invalid.subcommands[0].usage = usage.into();
        assert!(validate(&[invalid]).is_err());
    }
    let mut nested = command.clone();
    let child = &mut nested.subcommands[0];
    child.subcommands = vec![Command {
        name: "page".into(),
        usage: "/history before page".into(),
        description: "Third level".into(),
        subcommands: vec![],
        operator_only: false,
    }];
    assert!(validate(std::slice::from_ref(&nested)).is_ok());
    nested.subcommands[0].subcommands[0].subcommands = vec![Command {
        name: "extra".into(),
        usage: "/history before page extra".into(),
        description: "Fourth level".into(),
        subcommands: vec![],
        operator_only: false,
    }];
    assert!(validate(&[nested]).is_err());
    let mut wide = command;
    wide.subcommands = (0..63)
        .map(|n| Command {
            name: format!("mode{n}"),
            usage: format!("/history mode{n}"),
            description: "Mode".into(),
            subcommands: vec![],
            operator_only: false,
        })
        .collect();
    assert!(validate(std::slice::from_ref(&wide)).is_ok());
    assert!(validate(&[vec![wide], catalogue()].concat()).is_err());
}
#[tokio::test]
async fn scoped_runtime_discovery_does_not_require_configuration_or_operator_grants() {
    let (app, _token) = fixture();
    let conversation = conversation(&app);
    let worker = scoped_worker(&app, "commands", &[&conversation], &["read", "send"]).await;
    let worker = context(&app, &worker);
    let mut runtime = Runtime::default();
    runtime
        .apply(&app, &worker, Some(Control::Ready))
        .await
        .unwrap();
    let request = runtime.next().unwrap();
    assert_eq!(request["conversation_id"], conversation);
    runtime
        .apply(
            &app,
            &worker,
            Some(Control::Response {
                id: request["id"].as_str().unwrap().into(),
                commands: catalogue(),
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .len(),
        1
    );
    assert!(
        runtime.next().is_none(),
        "no query leaks outside the credential scope"
    );
}
#[tokio::test]
async fn browser_catalogues_are_session_authenticated_and_conversation_authorized() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    let conversation = publish(&app, &context, &mut runtime);
    let hash = app.engine_read().unwrap().data.users["admin"].hash.clone();
    app.engine()
        .unwrap()
        .login("catalogue-browser".into(), "admin", &hash, None)
        .unwrap();
    for (cookie, id, expected) in [
        (None, conversation.as_str(), StatusCode::UNAUTHORIZED),
        (
            Some("chat_session=catalogue-browser"),
            conversation.as_str(),
            StatusCode::OK,
        ),
        (
            Some("chat_session=catalogue-browser"),
            "missing",
            StatusCode::FORBIDDEN,
        ),
    ] {
        let mut request = Request::builder().uri(format!("/api/bot-commands?conversation_id={id}"));
        request = request.header("sec-fetch-site", "same-origin");
        if let Some(cookie) = cookie {
            request = request.header(header::COOKIE, cookie);
        }
        let response = web::router(app.clone())
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
        if expected == StatusCode::OK {
            let value: serde_json::Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap())
                    .unwrap();
            assert_eq!(value["bots"][0]["commands"][0]["name"], "/model");
        }
    }
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("viewer", "viewer-hash".into(), false, false)
            .unwrap();
        engine
            .execute(None, None, "/room add viewer #support")
            .unwrap();
        engine
            .execute(None, None, "/grant viewer user #support")
            .unwrap();
        engine
            .login("batch-viewer".into(), "viewer", "viewer-hash", None)
            .unwrap();
    }
    let read_all = || {
        web::router(app.clone()).oneshot(
            Request::builder()
                .uri("/api/bot-commands")
                .header("sec-fetch-site", "same-origin")
                .header(header::COOKIE, "chat_session=batch-viewer")
                .body(Body::empty())
                .unwrap(),
        )
    };
    let response = read_all().await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let value: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert_eq!(value["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(value["conversations"][0]["conversation_id"], conversation);
    assert_eq!(
        value["conversations"][0]["bots"][0]["commands"][0]["name"],
        "/model"
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/room kick viewer #support")
        .unwrap();
    let response = read_all().await.unwrap();
    let value: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap();
    assert!(value["conversations"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn advertised_bot_command_directory_honors_worker_scope() {
    let (app, token) = fixture();
    let mut runtime = Runtime::default();
    let room = publish(&app, &context(&app, &token), &mut runtime);
    let reader = scoped_worker(&app, "catalogue-reader", &[&room], &["read"]).await;
    let excluded = scoped_worker(&app, "catalogue-excluded", &[], &["read"]).await;
    let path = "/api/bot-commands";
    let (status, page) = request(&app, Some(&reader), "GET", path, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{page}");
    assert_eq!(page["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(page["conversations"][0]["conversation_id"], room);
    assert_eq!(
        page["conversations"][0]["bots"][0]["commands"][0]["name"],
        "/model"
    );
    let (_, empty) = request(&app, Some(&excluded), "GET", path, json!({})).await;
    assert_eq!(empty["conversations"], json!([]));
    assert_eq!(
        request(
            &app,
            Some(&excluded),
            "GET",
            &format!("{path}?conversation_id={room}"),
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(&app, None, "GET", path, json!({})).await.0,
        StatusCode::FORBIDDEN
    );
}

#[test]
fn private_catalogues_are_visible_only_to_authorized_participants() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let id = {
        let mut engine = app.engine().unwrap();
        engine
            .execute(Some("admin"), None, "/tell helper hello")
            .unwrap();
        for grant in ["r:message.read", "w:message.create", "r:member.list"] {
            engine
                .execute(
                    None,
                    None,
                    &format!("/grant helper @private:admin:helper {grant}"),
                )
                .unwrap();
        }
        engine
            .provision("outsider", "hash".into(), false, false)
            .unwrap();
        engine.data.private.values().next().unwrap().id.clone()
    };
    let mut runtime = Runtime::default();
    runtime.control(&app, &context, Control::Ready).unwrap();
    while let Some(request) = runtime.next() {
        runtime
            .control(
                &app,
                &context,
                Control::Response {
                    id: request["id"].as_str().unwrap().into(),
                    commands: catalogue(),
                },
            )
            .unwrap();
    }
    let engine = app.engine_read().unwrap();
    assert_eq!(
        app.bot_runtimes
            .commands
            .visible(&engine, "admin", &id)
            .unwrap()
            .len(),
        1
    );
    assert!(
        app.bot_runtimes
            .commands
            .visible(&engine, "outsider", &id)
            .is_err()
    );
}

#[test]
fn operator_catalogues_follow_current_bot_owner_and_admin_membership() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    {
        let mut engine = app.engine().unwrap();
        for name in ["bob", "carol"] {
            engine.provision(name, "hash".into(), false, false).unwrap();
            engine
                .execute(None, None, &format!("/add {name} #support"))
                .unwrap();
        }
        engine.execute(None, None, "/bot owner helper bob").unwrap();
    }
    let mut runtime = Runtime::default();
    runtime.control(&app, &context, Control::Ready).unwrap();
    let request = runtime.next().unwrap();
    let id = request["conversation_id"].as_str().unwrap();
    let mut commands = catalogue();
    commands[0].operator_only = true;
    runtime
        .control(
            &app,
            &context,
            Control::Response {
                id: request["id"].as_str().unwrap().into(),
                commands,
            },
        )
        .unwrap();
    {
        let engine = app.engine_read().unwrap();
        assert_eq!(
            app.bot_runtimes
                .commands
                .visible(&engine, "admin", id)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            app.bot_runtimes
                .commands
                .visible(&engine, "bob", id)
                .unwrap()
                .len(),
            1
        );
        assert!(
            app.bot_runtimes
                .commands
                .visible(&engine, "carol", id)
                .unwrap()
                .is_empty()
        );
    }
    app.engine()
        .unwrap()
        .execute(None, None, "/bot owner helper carol")
        .unwrap();
    let engine = app.engine_read().unwrap();
    assert!(
        app.bot_runtimes
            .commands
            .visible(&engine, "bob", id)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        app.bot_runtimes
            .commands
            .visible(&engine, "carol", id)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn metadata_refresh_keeps_cached_catalogues_without_requerying_plugins() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut runtime = Runtime::default();
    let conversation = publish(&app, &context, &mut runtime);
    for _ in 0..10 {
        runtime.refresh(&app, &context).unwrap();
        assert!(
            runtime.next().is_none(),
            "cached catalogues must be reused for the socket lifetime"
        );
    }
    assert_eq!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .len(),
        1
    );
    runtime.control(&app, &context, Control::Changed).unwrap();
    let pending = runtime.next().unwrap();
    for _ in 0..10 {
        runtime.refresh(&app, &context).unwrap();
    }
    assert!(
        runtime.next().is_none(),
        "metadata churn must not restart a pending request"
    );
    runtime
        .control(
            &app,
            &context,
            Control::Response {
                id: pending["id"].as_str().unwrap().into(),
                commands: vec![],
            },
        )
        .unwrap();
    assert!(
        app.bot_runtimes
            .commands
            .visible(&app.engine_read().unwrap(), "admin", &conversation)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn commands_response_rejects_removed_expires_in_field() {
    assert!(
        serde_json::from_value::<Control>(json!({
            "kind": "commands_response",
            "id": "query",
            "expires_in": 300,
            "commands": []
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<Control>(json!({
            "kind": "commands_response",
            "id": "query",
            "commands": []
        }))
        .is_ok()
    );
}

#[tokio::test]
async fn command_directory_pages_are_bounded_ordered_and_complete() {
    let (app, token) = fixture();
    let expected = {
        let mut engine = app.engine().unwrap();
        for n in 0..60 {
            let name = format!("page{n}");
            engine
                .execute(Some("admin"), None, &format!("/new room {name}"))
                .unwrap();
            engine
                .execute(Some("admin"), None, &format!("/room add helper #{name}"))
                .unwrap();
            engine
                .execute(Some("admin"), None, &format!("/grant helper user #{name}"))
                .unwrap();
        }
        engine
            .login("directory-pages".into(), "admin", "hash", None)
            .unwrap();
        let mut ids: Vec<_> = engine
            .bot_index
            .conversations
            .keys()
            .filter(|id| {
                engine
                    .bot_target("admin", id, crate::engine::authorization::Action::Read)
                    .is_ok()
            })
            .cloned()
            .collect();
        ids.sort();
        ids
    };
    // With no published bot commands, the directory returns empty in one request.
    let empty_response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .uri("/api/bot-commands")
                .header(header::ORIGIN, "http://localhost:5173")
                .header(header::COOKIE, "chat_session=directory-pages")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(empty_response.status(), StatusCode::OK);
    let empty_value: Value =
        serde_json::from_slice(&to_bytes(empty_response.into_body(), 65536).await.unwrap())
            .unwrap();
    assert_eq!(empty_value, json!({"conversations": [], "next": null}));

    // Publish commands across all 61 conversations and verify bounded pagination.
    let worker = context(&app, &token);
    let mut runtime = Runtime::default();
    runtime.control(&app, &worker, Control::Ready).unwrap();
    while let Some(request) = runtime.next() {
        runtime
            .control(
                &app,
                &worker,
                Control::Response {
                    id: request["id"].as_str().unwrap().into(),
                    commands: catalogue(),
                },
            )
            .unwrap();
    }
    let mut after = None;
    let mut actual = Vec::new();
    let mut pages = 0;
    loop {
        let path = after.as_ref().map_or_else(
            || "/api/bot-commands".to_owned(),
            |id| format!("/api/bot-commands?after={id}"),
        );
        let response = web::router(app.clone())
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header(header::ORIGIN, "http://localhost:5173")
                    .header(header::COOKIE, "chat_session=directory-pages")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let value: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        let entries = value["conversations"].as_array().unwrap();
        assert!(entries.len() <= 32);
        actual.extend(
            entries
                .iter()
                .map(|entry| entry["conversation_id"].as_str().unwrap().to_owned()),
        );
        pages += 1;
        assert!(pages < 10, "pagination must advance");
        after = value["next"].as_str().map(str::to_owned);
        if after.is_none() {
            break;
        }
    }
    assert_eq!(pages, 2);
    assert_eq!(actual, expected);
}

#[test]
fn metadata_refresh_and_empty_catalogues_do_not_spam_browser_invalidations() {
    let (app, token) = fixture();
    let context = context(&app, &token);
    let mut notices = app.changes.subscribe();
    let mut runtime = Runtime::default();
    runtime.control(&app, &context, Control::Ready).unwrap();
    let request = runtime.next().unwrap();
    let id = request["conversation_id"].as_str().unwrap().to_owned();
    runtime
        .control(
            &app,
            &context,
            Control::Response {
                id: request["id"].as_str().unwrap().into(),
                commands: vec![],
            },
        )
        .unwrap();
    assert!(
        notices.try_recv().is_err(),
        "empty catalogue publication must not notify browsers"
    );
    drop(runtime);
    assert!(
        notices.try_recv().is_err(),
        "disconnecting a bot with empty catalogues must not notify browsers"
    );
    let mut runtime = Runtime::default();
    let published = publish(&app, &context, &mut runtime);
    assert_eq!(published, id);
    assert!(matches!(
        notices.try_recv(),
        Ok(crate::web::Change::BotCommands(changed)) if changed == id
    ));
    for _ in 0..5 {
        runtime.refresh(&app, &context).unwrap();
        assert!(
            notices.try_recv().is_err(),
            "unchanged metadata refresh must not emit BotCatalogues"
        );
    }
    let headers = {
        let mut engine = app.engine().unwrap();
        let hash = engine.data.users["admin"].hash.clone();
        engine
            .login("hint-viewer".into(), "admin", &hash, None)
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "chat_session=hint-viewer".parse().unwrap());
        headers
    };
    let (_, frames) =
        crate::web::updates::browser(&app, &headers, false, &[crate::web::Change::All]).unwrap();
    let snapshot: Value = serde_json::from_str(&frames[0]).unwrap();
    assert_eq!(snapshot["bot_commands"], json!(true));
    drop(runtime);
    assert!(matches!(
        notices.try_recv(),
        Ok(crate::web::Change::BotCatalogues(ids)) if ids.contains(&id)
    ));
    let (_, frames) = crate::web::updates::browser(
        &app,
        &headers,
        false,
        &[crate::web::Change::BotCatalogues(std::sync::Arc::new(
            [id.clone()].into(),
        ))],
    )
    .unwrap();
    let frame: Value = serde_json::from_str(&frames[0]).unwrap();
    assert_eq!(
        frame,
        json!({"kind": "bot_commands", "conversation_id": id, "empty": true})
    );
    let (_, frames) =
        crate::web::updates::browser(&app, &headers, false, &[crate::web::Change::All]).unwrap();
    let snapshot: Value = serde_json::from_str(&frames[0]).unwrap();
    assert_eq!(snapshot["bot_commands"], json!(false));
}
