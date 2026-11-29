use super::*;

#[tokio::test]
async fn sudo_authorizes_web_special_commands_without_changing_the_caller() {
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    let actor_hash = crate::engine::hash_password("actor-old-password").unwrap();
    engine
        .provision("actor", actor_hash.clone(), false, false)
        .unwrap();
    engine
        .provision("target", "hash".into(), false, false)
        .unwrap();
    engine.execute(None, None, "/grant target su").unwrap();
    engine.execute(None, None, "/user disable target").unwrap();
    engine.execute(None, None, "/room new team").unwrap();
    engine.execute(None, None, "/revoke actor user").unwrap();
    for permission in ["/sudo", "x:command.sudo"] {
        engine
            .execute(None, None, &format!("/grant actor @global {permission}"))
            .unwrap();
    }
    engine
        .login("fixture".into(), "actor", &actor_hash, None)
        .unwrap();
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
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("chat_session=fixture"),
    );
    for (text, changed, expected) in [
        ("/sudo /system configs", false, None),
        (
            "/sudo /user passwd actor-old-password actor-new-password",
            true,
            Some("Password changed. Other sessions signed out."),
        ),
        (
            "/sudo /user reset target password long-sudo-password",
            true,
            Some("Account target password reset."),
        ),
        (
            "/sudo /user enable target",
            true,
            Some("Enabled target. Previous room access and ownership are not restored."),
        ),
        (
            "/sudo /user new created long-created-password admin",
            true,
            Some("Account created created."),
        ),
        ("/sudo /clear", false, Some("Done.")),
        ("/sudo /logout", false, Some("Done.")),
    ] {
        let input = super::commands::Input {
            markdown: false,
            id: 1,
            room: None,
            text: text.into(),
        };
        let mut notices = app.changes.subscribe();
        let (reply, mutation) = super::commands::execute_input(&app, &headers, "actor", &input)
            .await
            .unwrap();
        if let Some(expected) = expected {
            assert_eq!(reply, expected, "{text}");
        } else {
            let raw = reply
                .split("```json\n")
                .nth(1)
                .unwrap()
                .split("\n```")
                .next()
                .unwrap();
            let config: serde_json::Value = serde_json::from_str(raw).unwrap();
            assert_eq!(config["bind"], "127.0.0.1:3000");
        }
        // Native accepted work publishes before returning; compatibility paths
        // still hand their committed notification to the socket adapter.
        let published = notices.try_recv().ok();
        assert_eq!(
            usize::from(mutation.is_some()) + usize::from(published.is_some()),
            usize::from(changed),
            "{text}"
        );
        assert!(notices.try_recv().is_err());
        assert!(!app.engine().unwrap().is_su(Some("actor")));
    }
    let join = super::commands::Input {
        markdown: false,
        id: 2,
        room: None,
        text: "/sudo /room join #team".into(),
    };
    let mut notices = app.changes.subscribe();
    let (reply, mutation) = super::commands::execute_input(&app, &headers, "actor", &join)
        .await
        .unwrap();
    assert_eq!(reply, "Joined #team.");
    let actor_id = app
        .engine_read()
        .unwrap()
        .account_id("actor")
        .unwrap()
        .to_owned();
    let published = notices.try_recv().ok();
    assert_eq!(
        usize::from(mutation.is_some()) + usize::from(published.is_some()),
        1
    );
    assert!(
        matches!(mutation.or(published), Some(Change::Metadata(notice)) if notice.targets(&actor_id))
    );
    let snapshot = app.engine().unwrap().snapshot("actor").unwrap();
    let room = snapshot.rooms.iter().find(|r| r.name == "team").unwrap();
    assert!(room.members.contains("actor"));
    assert!(room.permissions.contains(&"w:message.create".into()));
    assert!(snapshot.groups.is_empty());
    let repeated = super::commands::Input {
        text: "/sudo /room join #team".into(),
        ..join
    };
    let (repeated_reply, mutation) =
        super::commands::execute_input(&app, &headers, "actor", &repeated)
            .await
            .unwrap();
    assert_eq!(reply, repeated_reply);
    assert!(mutation.is_none());
    for (command, expected) in [
        ("/man sudo", crate::manual::manual(Some("sudo"))),
        ("/room join #missing", Err("Room not found.".into())),
    ] {
        let elevated = super::commands::Input {
            markdown: false,
            id: 3,
            room: None,
            text: format!("/sudo {command}"),
        };
        let elevated_result =
            super::commands::execute_input(&app, &headers, "actor", &elevated).await;
        assert_eq!(
            expected,
            elevated_result.map(|(reply, _)| reply),
            "{command}"
        );
    }
    let e = app.engine().unwrap();
    assert!(crate::engine::verify_password(
        "actor-new-password",
        &e.data.users["actor"].hash
    ));
    assert_eq!(e.session("fixture").as_deref(), Some("actor"));
    assert!(crate::engine::verify_password(
        "long-sudo-password",
        &e.data.users["target"].hash
    ));
    assert!(e.is_su(Some("target")));
    assert!(e.is_admin("created"));
    assert_eq!(
        e.data.policy.audit.back().unwrap().actor_id,
        e.data.users["actor"].id
    );
    assert!(e.groups(Some("actor")).is_empty());
}

#[test]
fn displayed_configuration_remains_one_json_document_without_runtime_metrics() {
    let config = Config::default();
    let result: serde_json::Value = serde_json::from_str(&config.display().unwrap()).unwrap();
    assert!(result.get("history_cache").is_none());
    assert_eq!(result["max_messages"], 1000);
    assert_eq!(result["bind"], config.bind);
}

#[tokio::test]
#[allow(clippy::panic)] // Include the failing command in table-driven assertions.
async fn every_catalogued_command_form_runs_through_web_dispatch() {
    let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
    let hash = crate::engine::hash_password("actor-old-password").unwrap();
    engine
        .provision("actor", hash.clone(), true, false)
        .unwrap();
    engine.execute(None, None, "/grant actor su").unwrap();
    for name in ["bob", "ls", "get"] {
        engine.provision(name, "hash".into(), false, false).unwrap();
    }
    engine
        .login("fixture".into(), "actor", &hash, None)
        .unwrap();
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
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static("chat_session=fixture"),
    );
    let probes = [
        (None, "/room new #team"),
        (None, "/room ls"),
        (None, "/room add bob #team"),
        (Some("team"), "/room add ls"),
        (Some("team"), "/room add get"),
        (Some("team"), "/room join #team"),
        (Some("team"), "/user ls #team"),
        (Some("team"), "/user set @all label member"),
        (Some("team"), "/user get @all"),
        (Some("team"), "/grant bob #team w:message.react"),
        (Some("team"), "/revoke bob #team w:message.react"),
        (Some("team"), "/grant bob user #team"),
        (Some("team"), "/revoke bob user #team"),
        (Some("team"), "/room add bob"),
        (Some("team"), "/room kick ls"),
        (Some("team"), "/room owner bob"),
        (Some("team"), "/room leave"),
        (None, "/room join #team"),
        (Some("team"), "/help"),
        (Some("team"), "/man room"),
        (Some("team"), "/permissions"),
        (Some("team"), "/debug on"),
        (Some("team"), "/whoami"),
        (Some("team"), "/tell bob private-message"),
        (Some("team"), "original-message"),
        (Some("team"), "/reply $message reply-message"),
        (Some("team"), "/react $message helpful"),
        (Some("team"), "/edit $message edited-message"),
        (Some("team"), "/history"),
        (Some("team"), "/history #team"),
        (Some("team"), "/retract $message"),
        (Some("team"), "/clean 7d #team --dry-run"),
        (Some("team"), "/clean 7d #team"),
        (None, "/system"),
        (None, "/sudo /whoami"),
        // Clear/logout are browser-local; their elevated forms authorize here.
        (None, "/sudo /clear"),
        (None, "/sudo /logout"),
        (Some("team"), "/bot new helper"),
        (Some("team"), "/bot ls"),
        (Some("team"), "/bot info helper"),
        (None, "/bot owner helper bob"),
        (None, "/bot token new helper worker"),
        (None, "/bot token ls helper"),
        (None, "/bot token rm helper $token"),
        (None, "/bot rm helper @global"),
        (None, "/invite new"),
        (None, "/invite ls"),
        (None, "/invite revoke $invite"),
        (None, "/user new created long-created-password user"),
        (None, "/user reset created password long-reset-password"),
        (None, "/user disable created"),
        (None, "/user enable created"),
        (None, "/user rename created renamed"),
        (None, "/user delete renamed"),
        (None, "/user passwd actor-old-password actor-new-password"),
        (None, "/room rename #team renamed"),
        (None, "/room delete #renamed"),
    ];
    let command_path = |text: &str| {
        let parts = text.split_whitespace().collect::<Vec<_>>();
        let count = match parts.as_slice() {
            ["/bot", "token", ..] => 3,
            ["/user" | "/room" | "/bot" | "/invite", ..] => 2,
            _ => 1,
        };
        parts.into_iter().take(count).collect::<Vec<_>>().join(" ")
    };
    let mut covered = std::collections::BTreeSet::new();
    let mut message = String::new();
    let mut token_id = String::new();
    let mut invite_id = String::new();
    for (room, source) in probes {
        let text = source
            .replace("$message", &message)
            .replace("$token", &token_id)
            .replace("$invite", &invite_id);
        let input = super::commands::Input {
            id: 1,
            room: room.map(str::to_owned),
            text: text.clone(),
            markdown: false,
        };
        let (reply, change) = super::commands::execute_input(&app, &headers, "actor", &input)
            .await
            .unwrap_or_else(|error| panic!("{text}: {error}"));
        if source.ends_with("--dry-run") {
            assert!(change.is_none());
            assert!(reply.starts_with("## Cleanup preview"));
        }
        covered.insert(command_path(source));
        if source == "/sudo /clear" {
            covered.insert("/clear".into());
        }
        if source == "/sudo /logout" {
            covered.insert("/logout".into());
        }
        if source == "original-message" {
            message = app
                .engine_read()
                .unwrap()
                .history("actor", "team")
                .unwrap()
                .messages
                .last()
                .unwrap()
                .id
                .clone();
        }
        if source == "/invite new" {
            invite_id = reply
                .lines()
                .nth(1)
                .unwrap()
                .strip_prefix("ID: ")
                .unwrap()
                .into();
        }
        if source.starts_with("/bot token new") {
            token_id = reply.split_whitespace().nth(3).unwrap().to_owned();
        }
        if source.starts_with("/room add") {
            let name = source.split_whitespace().nth(2).unwrap();
            assert!(
                app.engine_read().unwrap().data.rooms["team"]
                    .members
                    .contains(name),
                "{source}"
            );
        }
    }
    for command in crate::commands::available(true, false) {
        for form in crate::commands::usage_forms(command) {
            assert!(
                covered.contains(&command_path(&form)),
                "Missing success probe for {form}"
            );
        }
    }
    let engine = app.engine_read().unwrap();
    assert!(!engine.data.rooms.contains_key("renamed"));
    assert!(!engine.data.users.contains_key("renamed"));
    assert!(crate::engine::verify_password(
        "actor-new-password",
        &engine.data.users["actor"].hash
    ));
}
