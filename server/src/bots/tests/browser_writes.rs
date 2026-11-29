use super::*;

#[tokio::test]
async fn browser_native_text_preserves_send_only_permissions_and_committed_notifications() {
    let (app, _) = fixture();
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("writer", "hash".into(), false, false)
            .unwrap();
        engine.execute(None, None, "/revoke writer user").unwrap();
        engine
            .execute(None, None, "/grant writer #support w:message.create")
            .unwrap();
        engine
            .execute(None, None, "/grant writer #support w:message.mention.all")
            .unwrap();
        engine
            .login("writer".into(), "writer", "hash", None)
            .unwrap();
    }
    let id = conversation(&app);
    let before = app.engine_read().unwrap().data.next_sequence;
    let mut changes = app.changes.subscribe();
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, "chat_session=writer".parse().unwrap());
    let input = commands::Input {
        id: 1,
        room: Some("support".into()),
        text: "  **native** @all @admin @outsider  ".into(),
        markdown: true,
    };
    let (reply, change) = commands::execute_input(&app, &headers, "writer", &input)
        .await
        .unwrap();
    assert!(reply.is_empty());
    assert!(
        change.is_none(),
        "the accepted task already broadcast the commit"
    );
    assert!(
        matches!(changes.try_recv().unwrap(), web::Change::Conversation(changed) if changed == id)
    );
    assert!(changes.try_recv().is_err());
    {
        let engine = app.engine_read().unwrap();
        assert!(engine.history("writer", "support").is_err());
        let page = engine.history("admin", "support").unwrap();
        let sent = page.messages.last().unwrap();
        assert_eq!(sent.text, "**native** @all @admin @outsider");
        assert!(sent.markdown);
        assert!(sent.mention_all);
        assert_eq!(sent.sequence, before + 1);
        assert!(sent.mentions.contains("admin"));
        assert!(!sent.mentions.contains("outsider"));
    }
    let attachment = commands::Input {
        text: format!("![denied](/api/media/{}/file)", uuid::Uuid::new_v4()),
        ..input
    };
    assert!(
        commands::execute_input(&app, &headers, "writer", &attachment)
            .await
            .unwrap_err()
            .contains("r:message.read")
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke writer #support w:message.create")
        .unwrap();
    assert!(
        commands::execute_input(
            &app,
            &headers,
            "writer",
            &commands::Input {
                text: "denied".into(),
                ..attachment
            }
        )
        .await
        .is_err()
    );
    assert_eq!(app.engine_read().unwrap().data.next_sequence, before + 1);
}

#[tokio::test]
async fn browser_native_tell_creates_once_rolls_back_failures_and_survives_restart() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite");
    let (app, _) = fixture_with_engine(Engine::open(&path).unwrap());
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("bob", "hash".into(), false, false)
            .unwrap();
        engine.login("admin".into(), "admin", "hash", None).unwrap();
        engine.login("bob".into(), "bob", "hash", None).unwrap();
    }
    let before = app.engine_read().unwrap().data.next_sequence;
    let db = crate::engine::database::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject_first_dm BEFORE INSERT ON messages WHEN json_extract(NEW.json,'$.text')='fail first' BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
    let mut changes = app.changes.subscribe();
    let mut admin_headers = HeaderMap::new();
    admin_headers.insert(header::COOKIE, "chat_session=admin".parse().unwrap());
    let mut bob_headers = HeaderMap::new();
    bob_headers.insert(header::COOKIE, "chat_session=bob".parse().unwrap());
    let failed = commands::Input {
        id: 1,
        room: None,
        text: "/tell bob fail first".into(),
        markdown: false,
    };
    assert!(
        commands::execute_input(&app, &admin_headers, "admin", &failed)
            .await
            .is_err()
    );
    {
        let engine = app.engine_read().unwrap();
        assert!(engine.data.private.is_empty());
        assert_eq!(engine.data.next_sequence, before);
    }
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM entities WHERE kind='private'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT sequence FROM counters WHERE id=1", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        i64::try_from(before).unwrap()
    );
    assert!(changes.try_recv().is_err());
    db.execute_batch("DROP TRIGGER reject_first_dm;").unwrap();
    let first = commands::Input {
        text: "/tell bob **first** @bob @outsider".into(),
        markdown: true,
        ..failed
    };
    let second = commands::Input {
        id: 2,
        room: None,
        text: "/tell admin second".into(),
        markdown: false,
    };
    let (one, two) = tokio::join!(
        commands::execute_input(&app, &admin_headers, "admin", &first),
        commands::execute_input(&app, &bob_headers, "bob", &second),
    );
    assert_eq!(one.unwrap().0, "Private message sent to bob.");
    assert_eq!(two.unwrap().0, "Private message sent to admin.");
    let metadata = changes.try_recv().unwrap();
    assert!(matches!(metadata, web::Change::Metadata(_)));
    assert!(matches!(
        changes.try_recv().unwrap(),
        web::Change::Conversation(_)
    ));
    assert!(changes.try_recv().is_err());
    let id = {
        let engine = app.engine_read().unwrap();
        assert_eq!(engine.data.private.len(), 1);
        let chat = &engine.data.private["admin:bob"];
        assert_eq!(chat.revision, 2);
        let page = engine.history("bob", "@direct:admin").unwrap();
        assert_eq!(page.messages.len(), 2);
        assert_eq!(page.messages[0].sequence, before + 1);
        assert_eq!(page.messages[1].sequence, before + 2);
        let original = page
            .messages
            .iter()
            .find(|message| message.from == "admin")
            .unwrap();
        assert!(original.markdown);
        assert_eq!(original.to.as_deref(), Some("bob"));
        assert_eq!(original.private_id, chat.id);
        assert!(original.mentions.contains("bob"));
        assert!(!original.mentions.contains("outsider"));
        let snapshot = engine.snapshot("bob").unwrap();
        assert!(
            serde_json::to_string(&snapshot)
                .unwrap()
                .contains("**first**")
        );
        chat.id.clone()
    };
    // Explicit messaging rights keep existing chats usable without Direct.
    {
        let mut engine = app.engine().unwrap();
        engine.execute(None, None, "/revoke bob user").unwrap();
        for permission in ["/tell", "w:message.create", "r:message.read"] {
            engine
                .execute(None, None, &format!("/grant bob @global {permission}"))
                .unwrap();
        }
    }
    commands::execute_input(&app, &bob_headers, "bob", &second)
        .await
        .unwrap();
    let denied = commands::Input {
        text: "/tell helper denied".into(),
        ..second
    };
    assert!(
        commands::execute_input(&app, &bob_headers, "bob", &denied)
            .await
            .unwrap_err()
            .contains("w:private.create")
    );
    assert_eq!(app.engine_read().unwrap().data.private.len(), 1);
    drop(db);
    drop(app);
    let reopened = Engine::open(&path).unwrap();
    assert_eq!(reopened.data.private["admin:bob"].id, id);
    assert_eq!(reopened.data.private["admin:bob"].revision, 3);
    assert_eq!(
        reopened
            .history("bob", "@direct:admin")
            .unwrap()
            .messages
            .len(),
        3
    );
    assert_eq!(reopened.data.next_sequence, before + 3);
}

async fn browser_execute(
    app: &App,
    user: &str,
    view: Option<&str>,
    text: String,
    markdown: bool,
) -> Result<String, String> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("chat_session={user}").parse().unwrap(),
    );
    commands::execute_input(
        app,
        &headers,
        user,
        &commands::Input {
            id: 1,
            room: view.map(str::to_owned),
            text,
            markdown,
        },
    )
    .await
    .map(|(reply, change)| {
        assert!(change.is_none(), "native task already publishes the change");
        reply
    })
}

async fn browser_action_contract(app: App) {
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("bob", "hash".into(), false, false)
            .unwrap();
        engine
            .execute(None, None, "/room add bob #support")
            .unwrap();
        engine
            .execute(None, None, "/grant admin #support w:message.edit.any")
            .unwrap();
        for user in ["admin", "bob"] {
            engine.login(user.into(), user, "hash", None).unwrap();
        }
    }
    browser_execute(
        &app,
        "bob",
        Some("support"),
        "**original** @admin".into(),
        true,
    )
    .await
    .unwrap();
    let original = app
        .engine_read()
        .unwrap()
        .history("admin", "support")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .clone();
    let before = app.engine_read().unwrap().data.next_sequence;
    let upload = {
        let engine = app.engine_read().unwrap();
        let room = &engine.data.rooms["support"].id;
        let mut media = engine
            .allocate_media("admin", room, "editor.png", 8)
            .unwrap();
        media.ready = true;
        media.object_key = media.final_key();
        media.content_type = "image/png".into();
        engine.finish_media("admin", &media).unwrap();
        media
    };
    let edited_text = format!(
        "edited ![editor](/api/media/{}/file) @admin @outsider",
        upload.id
    );
    assert_eq!(
        browser_execute(
            &app,
            "admin",
            Some("support"),
            format!("/edit {} {edited_text}", original.id),
            false
        )
        .await
        .unwrap(),
        "Message edited."
    );
    {
        let engine = app.engine_read().unwrap();
        let edited = engine
            .history("admin", "support")
            .unwrap()
            .messages
            .last()
            .unwrap()
            .clone();
        assert_eq!(edited.author_id, original.author_id);
        assert_eq!(edited.from, "bob");
        assert_eq!(edited.sequence, original.sequence);
        assert!(edited.markdown && edited.edited);
        assert!(!edited.mentions.contains("outsider"));
        assert!(engine.media_attached(&upload.id).unwrap());
    }
    // The original author can retain an existing attachment without owning it.
    let retained_text = format!("{edited_text} retained");
    browser_execute(
        &app,
        "bob",
        Some("support"),
        format!("/edit {} {retained_text}", original.id),
        false,
    )
    .await
    .unwrap();
    let mut changes = app.changes.subscribe();
    let revision = app.engine_read().unwrap().data.rooms["support"].revision;
    assert_eq!(
        browser_execute(
            &app,
            "bob",
            Some("support"),
            format!("/edit {} {retained_text}", original.id),
            false
        )
        .await
        .unwrap(),
        "Message unchanged."
    );
    assert_eq!(
        app.engine_read().unwrap().data.rooms["support"].revision,
        revision
    );
    assert!(changes.try_recv().is_err());
    for active in [true, false] {
        browser_execute(
            &app,
            "admin",
            Some("support"),
            format!("/react {} 👍", original.id),
            false,
        )
        .await
        .unwrap();
        let page = app
            .engine_read()
            .unwrap()
            .history("admin", "support")
            .unwrap();
        assert_eq!(
            page.messages.last().unwrap().reactions.contains_key("👍"),
            active
        );
    }
    assert_eq!(app.engine_read().unwrap().data.next_sequence, before);
    browser_execute(
        &app,
        "admin",
        Some("support"),
        format!("/reply {} quoted @bob", original.id),
        true,
    )
    .await
    .unwrap();
    let reply = app
        .engine_read()
        .unwrap()
        .history("admin", "support")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .clone();
    assert_eq!(reply.reply.as_ref().unwrap().id, original.id);
    assert_eq!(reply.reply.as_ref().unwrap().from, "bob");
    assert_eq!(reply.sequence, before + 1);
    assert!(
        browser_execute(
            &app,
            "bob",
            Some("support"),
            format!("/edit {} denied", reply.id),
            false
        )
        .await
        .unwrap_err()
        .contains("own messages")
    );
    app.engine()
        .unwrap()
        .execute(None, None, "/grant admin su")
        .unwrap();
    browser_execute(
        &app,
        "admin",
        None,
        format!("/edit {} global edit", reply.id),
        false,
    )
    .await
    .unwrap();
    for command in ["/reply", "/react"] {
        assert!(
            browser_execute(
                &app,
                "admin",
                None,
                format!("{command} {} denied", reply.id),
                false
            )
            .await
            .is_err()
        );
    }
    browser_execute(&app, "admin", None, "/tell bob private seed".into(), false)
        .await
        .unwrap();
    let seed = app
        .engine_read()
        .unwrap()
        .history("bob", "@direct:admin")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .clone();
    browser_execute(
        &app,
        "bob",
        Some("@direct:admin"),
        format!("/reply {} private reply @admin @outsider", seed.id),
        true,
    )
    .await
    .unwrap();
    let private = app
        .engine_read()
        .unwrap()
        .history("admin", "@direct:bob")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .clone();
    assert_eq!(private.from, "bob");
    assert_eq!(private.to.as_deref(), Some("admin"));
    assert_eq!(private.private_id, seed.private_id);
    assert_eq!(private.reply.as_ref().unwrap().id, seed.id);
    assert!(!private.mentions.contains("outsider"));
    browser_execute(
        &app,
        "bob",
        Some("@direct:admin"),
        format!("/edit {} private edited", private.id),
        false,
    )
    .await
    .unwrap();
    browser_execute(
        &app,
        "admin",
        Some("@direct:bob"),
        format!("/react {} 👍", private.id),
        false,
    )
    .await
    .unwrap();
    assert_eq!(app.engine_read().unwrap().data.next_sequence, before + 3);
}

#[tokio::test]
async fn browser_native_actions_preserve_authority_attachments_and_message_identity() {
    let (app, _) = fixture();
    browser_action_contract(app).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_browser_native_actions_preserve_editor_uploads_and_message_identity() {
    let fixture = crate::engine::database::tests::PostgresFixture::new();
    let (app, _) = fixture_with_engine(Engine::open_postgres(&fixture.url).unwrap());
    browser_action_contract(app).await;
}

async fn browser_history_contract(
    app: App,
    db: crate::engine::database::Connection,
    postgres: bool,
) {
    {
        let mut engine = app.engine().unwrap();
        engine
            .provision("bob", "hash".into(), false, false)
            .unwrap();
        engine
            .execute(None, None, "/room add bob #support")
            .unwrap();
        engine.execute(None, None, "/grant admin su").unwrap();
        engine.execute(None, None, "/room new other").unwrap();
        for user in ["admin", "bob"] {
            engine.login(user.into(), user, "hash", None).unwrap();
        }
    }
    let upload = {
        let engine = app.engine_read().unwrap();
        let mut media = engine
            .allocate_media("admin", &engine.data.rooms["support"].id, "photo.png", 8)
            .unwrap();
        media.ready = true;
        media.object_key = media.final_key();
        media.content_type = "image/png".into();
        engine.finish_media("admin", &media).unwrap();
        media
    };
    browser_execute(
        &app,
        "admin",
        Some("support"),
        format!("![photo](/api/media/{}/file)", upload.id),
        true,
    )
    .await
    .unwrap();
    let original = app
        .engine_read()
        .unwrap()
        .history("admin", "support")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .clone();
    browser_execute(
        &app,
        "bob",
        Some("support"),
        format!("/reply {} quoted", original.id),
        false,
    )
    .await
    .unwrap();
    let before = app.engine_read().unwrap().data.next_sequence;
    assert!(
        browser_execute(
            &app,
            "bob",
            Some("support"),
            format!("/retract {}", original.id),
            false
        )
        .await
        .unwrap_err()
        .contains("own messages")
    );
    let mut changes = app.changes.subscribe();
    assert_eq!(
        browser_execute(
            &app,
            "admin",
            Some("support"),
            format!("/retract {}", original.id),
            false
        )
        .await
        .unwrap(),
        "Message deleted."
    );
    assert!(matches!(
        changes.try_recv().unwrap(),
        web::Change::Conversation(_)
    ));
    assert!(changes.try_recv().is_err());
    {
        let engine = app.engine_read().unwrap();
        let retained = engine.history("admin", "support").unwrap();
        assert_eq!(retained.messages.len(), 1);
        assert!(retained.messages[0].reply.is_none());
        assert!(!engine.media_attached(&upload.id).unwrap());
        assert_eq!(engine.data.next_sequence, before);
        let audit = engine.data.policy.audit.back().unwrap();
        assert_eq!(audit.operation, "/retract");
        assert_eq!(audit.target, original.id);
        assert_eq!(audit.actor_id, engine.data.users["admin"].id);
    }
    for (view, text) in [
        (Some("support"), "injected rollback"),
        (Some("other"), "other room"),
        (None, "/tell bob private history"),
    ] {
        browser_execute(&app, "admin", view, text.into(), false)
            .await
            .unwrap();
    }
    // Force the deletion to fail after revision and audit preparation. Both a
    // single retraction and a multi-conversation cleanup must roll back fully.
    if postgres {
        db.execute_batch("CREATE FUNCTION reject_history_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF (OLD.json::json ->> 'text')='injected rollback' THEN RAISE EXCEPTION 'injected'; END IF; RETURN OLD; END $$; CREATE TRIGGER reject_history_delete BEFORE DELETE ON messages FOR EACH ROW EXECUTE FUNCTION reject_history_delete();").unwrap();
    } else {
        db.execute_batch("CREATE TRIGGER reject_history_delete BEFORE DELETE ON messages WHEN json_extract(OLD.json,'$.text')='injected rollback' BEGIN SELECT RAISE(ABORT,'injected'); END;").unwrap();
    }
    let fault = app
        .engine_read()
        .unwrap()
        .history("admin", "support")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .id
        .clone();
    let count = db
        .query_row("SELECT count(*) FROM messages", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    let audits = db
        .query_row("SELECT count(*) FROM audit_entries", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    let state = app.engine_read().unwrap().data.clone();
    let mut changes = app.changes.subscribe();
    for command in [format!("/retract {fault}"), "/clean -1 @global".into()] {
        assert!(
            browser_execute(&app, "admin", Some("support"), command, false)
                .await
                .is_err()
        );
        assert!(app.engine_read().unwrap().data == state);
        assert_eq!(
            db.query_row("SELECT count(*) FROM messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            count
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM audit_entries", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            audits
        );
        assert!(changes.try_recv().is_err());
    }
    db.execute_batch(if postgres {
        "DROP TRIGGER reject_history_delete ON messages; DROP FUNCTION reject_history_delete();"
    } else {
        "DROP TRIGGER reject_history_delete;"
    })
    .unwrap();
    {
        let mut engine = app.engine().unwrap();
        for permission in ["/clean", "x:history.clean"] {
            engine
                .execute(None, None, &format!("/grant bob @global {permission}"))
                .unwrap();
        }
        engine
            .execute(None, None, "/user set bob history.clean_min_age -1 @global")
            .unwrap();
        engine
            .execute(None, None, "/user set bob history.clean_min_age 0 #support")
            .unwrap();
    }
    assert!(
        browser_execute(&app, "bob", None, "/clean -1 @global".into(), false)
            .await
            .is_err()
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM messages", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        count
    );
    let state = app.engine_read().unwrap().data.clone();
    let preview = browser_execute(
        &app,
        "admin",
        None,
        "/clean -1 @global --dry-run".into(),
        false,
    )
    .await
    .unwrap();
    assert!(preview.contains(&format!("Messages matching: {count}")));
    assert!(app.engine_read().unwrap().data == state);
    assert!(changes.try_recv().is_err());
    let result = browser_execute(&app, "admin", None, "/clean -1 @global".into(), false)
        .await
        .unwrap();
    assert!(result.contains(&format!("Messages deleted: {count}")));
    assert_eq!(
        db.query_row("SELECT count(*) FROM messages", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert!(matches!(
        changes.try_recv().unwrap(),
        web::Change::Metadata(_)
    ));
    let state = app.engine_read().unwrap().data.clone();
    let revision = app.engine_read().unwrap().revision;
    browser_execute(&app, "admin", None, "/clean -1 @global".into(), false)
        .await
        .unwrap();
    assert!(app.engine_read().unwrap().data == state);
    assert_eq!(app.engine_read().unwrap().revision, revision);
    assert_eq!(state.policy.audit.back().unwrap().operation, "/clean");
    assert!(changes.try_recv().is_err());
    // Exercise the audit cap through the typed interface, then the native delta.
    let (database, actor) = {
        let engine = app.engine_read().unwrap();
        (
            engine
                .prepare_browser_message("admin", Some("support"), "audit fixture", false)
                .unwrap()
                .database,
            engine.data.users["admin"].id.clone(),
        )
    };
    let seeded = (0..1000)
        .map(|_| crate::engine::authorization::Audit {
            id: uuid::Uuid::new_v4().to_string(),
            time: 1,
            actor_id: actor.clone(),
            operation: "/seed".into(),
            target: "fixture".into(),
        })
        .collect::<std::collections::VecDeque<_>>();
    database
        .save_metadata(&crate::engine::database::MetadataWrite {
            operations: vec![crate::engine::database::MetadataOp::Audit(&seeded)],
        })
        .await
        .unwrap();
    app.engine().unwrap().data.policy.audit = seeded.clone();
    browser_execute(&app, "admin", Some("support"), "audit cap".into(), false)
        .await
        .unwrap();
    let id = app
        .engine_read()
        .unwrap()
        .history("admin", "support")
        .unwrap()
        .messages[0]
        .id
        .clone();
    browser_execute(
        &app,
        "admin",
        Some("support"),
        format!("/retract {id}"),
        false,
    )
    .await
    .unwrap();
    let engine = app.engine_read().unwrap();
    assert_eq!(engine.data.policy.audit.len(), 1000);
    assert_eq!(engine.data.policy.audit.front().unwrap().id, seeded[1].id);
    assert_eq!(
        engine.data.policy.audit.back().unwrap().operation,
        "/retract"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM audit_entries", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1000
    );
    assert_eq!(
        db.query_row(
            "SELECT entry_id FROM audit_entries ORDER BY sequence LIMIT 1",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        seeded[1].id
    );
}

#[tokio::test]
async fn browser_native_history_deletions_are_atomic_audited_and_noop_safe() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("chat.sqlite");
    let (app, _) = fixture_with_engine(Engine::open(&path).unwrap());
    let db = crate::engine::database::Connection::open(&path).unwrap();
    browser_history_contract(app, db, false).await;
    let engine = Engine::open(&path).unwrap();
    assert!(
        engine
            .history("admin", "support")
            .unwrap()
            .messages
            .is_empty()
    );
    assert!(
        engine
            .history("bob", "@direct:admin")
            .unwrap()
            .messages
            .is_empty()
    );
    assert_eq!(
        engine.data.policy.audit.back().unwrap().operation,
        "/retract"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_browser_native_history_deletions_are_atomic_audited_and_noop_safe() {
    let fixture = crate::engine::database::tests::PostgresFixture::new();
    let (app, _) = fixture_with_engine(Engine::open_postgres(&fixture.url).unwrap());
    let db = crate::engine::database::Connection::postgres(&fixture.url, false).unwrap();
    browser_history_contract(app, db, true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_cancelled_cleanup_releases_engine_and_does_not_block_unrelated_sends() {
    let fixture = crate::engine::database::tests::PostgresFixture::new();
    let (app, token) = fixture_with_engine(Engine::open_postgres(&fixture.url).unwrap());
    let first = conversation(&app);
    let second = {
        let mut engine = app.engine().unwrap();
        engine.login("admin".into(), "admin", "hash", None).unwrap();
        engine
            .execute(Some("admin"), None, "/room new other")
            .unwrap();
        engine
            .execute(None, None, "/room add helper #other")
            .unwrap();
        engine.data.rooms["other"].id.clone()
    };
    assert_eq!(
        send(
            &app,
            &token,
            "cleanup-seed",
            json!({"conversation_id":first,"text":"delete after cancellation"})
        )
        .await
        .0,
        StatusCode::OK
    );
    let before = app.engine_read().unwrap().data.next_sequence;
    let blocker = crate::engine::database::Connection::postgres(&fixture.url, false).unwrap();
    let hold = blocker.unchecked_transaction().unwrap();
    hold.query_row(
        "SELECT revision FROM entities WHERE kind='room' AND key='support' FOR UPDATE",
        [],
        |row| row.get::<_, i64>(0),
    )
    .unwrap();
    let mut changes = app.changes.subscribe();
    let cleaning = tokio::spawn({
        let app = app.clone();
        async move { browser_execute(&app, "admin", None, "/clean -1 #support".into(), false).await }
    });
    let inspect = crate::engine::database::Connection::postgres(&fixture.url, false).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
    loop {
        let waiting: bool = inspect.query_row("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE entities SET revision=$5 WHERE kind=$1%')", [], |row| row.get(0)).unwrap();
        if waiting {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "cleanup did not reach its revision lock"
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(app.engine.try_read().is_ok());
    let unrelated = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        send(
            &app,
            &token,
            "unrelated",
            json!({"conversation_id":second,"text":"concurrent append"}),
        ),
    )
    .await
    .unwrap();
    assert_eq!(unrelated.0, StatusCode::OK);
    cleaning.abort();
    assert!(cleaning.await.unwrap_err().is_cancelled());
    let (started, waiting) = tokio::sync::oneshot::channel();
    let metadata = tokio::task::spawn_blocking({
        let app = app.clone();
        move || {
            started.send(()).unwrap();
            app.engine()
                .unwrap()
                .execute(None, None, "/disable helper")
                .unwrap();
        }
    });
    waiting.await.unwrap();
    tokio::task::yield_now().await;
    assert!(!metadata.is_finished());
    assert!(app.engine.try_read().is_ok());
    hold.rollback().unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(2), metadata)
        .await
        .unwrap()
        .unwrap();
    {
        let engine = app.engine_read().unwrap();
        assert!(
            engine
                .history("admin", "support")
                .unwrap()
                .messages
                .is_empty()
        );
        assert_eq!(engine.history("admin", "other").unwrap().messages.len(), 1);
        assert_eq!(engine.data.next_sequence, before + 1);
        assert!(
            engine
                .data
                .policy
                .audit
                .iter()
                .any(|entry| entry.operation == "/clean")
        );
        assert_eq!(
            engine.data.policy.audit.back().unwrap().operation,
            "/disable"
        );
    }
    assert!(
        std::iter::from_fn(|| changes.try_recv().ok())
            .any(|change| matches!(change, web::Change::Conversation(id) if id == first))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires CHAT_TEST_POSTGRES_URL; run PostgreSQL tests with --test-threads=1"]
async fn postgres_async_sends_release_engine_and_order_metadata_after_cancelled_requests() {
    for ingress in 0..3 {
        let fixture = crate::engine::database::tests::PostgresFixture::new();
        let (app, token) = fixture_with_engine(Engine::open_postgres(&fixture.url).unwrap());
        app.engine()
            .unwrap()
            .login("browser".into(), "admin", "hash", None)
            .unwrap();
        let mut changes = app.changes.subscribe();
        let first = if ingress == 2 {
            app.engine_read()
                .unwrap()
                .browser_message_conversation(
                    "admin",
                    None,
                    "/tell helper accepted work survives cancellation",
                )
                .unwrap()
        } else {
            conversation(&app)
        };
        let second = {
            let mut engine = app.engine().unwrap();
            engine
                .execute(Some("admin"), None, "/new room other")
                .unwrap();
            engine
                .execute(None, None, "/room add helper #other")
                .unwrap();
            engine
                .execute(None, None, "/grant admin #other w:message.edit.any")
                .unwrap();
            engine
                .execute(None, None, "/grant admin #other w:message.retract.any")
                .unwrap();
            engine.data.rooms["other"].id.clone()
        };
        let seed = send(
            &app,
            &token,
            "seed",
            json!({"conversation_id":second,"text":"seed"}),
        )
        .await;
        assert_eq!(seed.0, StatusCode::OK);
        let message_id = seed.1["message"]["id"].as_str().unwrap().to_owned();
        let deletion_seed = send(
            &app,
            &token,
            "deletion-seed",
            json!({"conversation_id":second,"text":"delete independently"}),
        )
        .await;
        assert_eq!(deletion_seed.0, StatusCode::OK);
        let deletion_id = deletion_seed.1["message"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let before = app.engine_read().unwrap().data.next_sequence;
        let blocker = crate::engine::database::Connection::postgres(&fixture.url, false).unwrap();
        let hold = blocker.unchecked_transaction().unwrap();
        hold.query_row(
            "SELECT sequence FROM counters WHERE id=1 FOR UPDATE",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap();
        let sending = tokio::spawn({
            let app = app.clone();
            let token = token.clone();
            let first = first.clone();
            async move {
                if ingress != 0 {
                    let mut headers = HeaderMap::new();
                    headers.insert(header::COOKIE, "chat_session=browser".parse().unwrap());
                    commands::execute_input(
                        &app,
                        &headers,
                        "admin",
                        &commands::Input {
                            id: 1,
                            room: Some("support".into()),
                            text: if ingress == 2 {
                                "/tell helper accepted work survives cancellation".into()
                            } else {
                                "accepted work survives cancellation".into()
                            },
                            markdown: false,
                        },
                    )
                    .await
                    .unwrap();
                } else {
                    assert_eq!(send(
                    &app,
                    &token,
                    "cancelled-http",
                    json!({"conversation_id":first,"text":"accepted work survives cancellation"}),
                ).await.0, StatusCode::OK);
                }
            }
        });
        let inspect = crate::engine::database::Connection::postgres(&fixture.url, false).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        loop {
            let waiting: bool = inspect.query_row("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE counters SET sequence=sequence+1%RETURNING sequence')", [], |row| row.get(0)).unwrap();
            if waiting {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "HTTP append did not reach its counter lock"
            );
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        if ingress == 2 {
            assert!(
                app.engine_read().unwrap().data.private.is_empty(),
                "uncommitted first DM leaked its directory"
            );
        }
        // An independent native write and an engine reader must both progress while
        // the first HTTP request is blocked inside its PostgreSQL transaction.
        let reacted = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        request(
            &app,
            Some(&token),
            "PUT",
            "/api/bot/v1/reactions",
            json!({"conversation_id":second,"message_id":message_id,"reaction":"👍","active":true}),
        ),
    )
    .await
    .unwrap();
        assert_eq!(reacted.0, StatusCode::OK);
        let mut headers = HeaderMap::new();
        headers.insert(header::COOKIE, "chat_session=browser".parse().unwrap());
        for text in [
            format!("/react {message_id} ✅"),
            format!("/edit {message_id} browser edit while append waits"),
        ] {
            tokio::time::timeout(
                std::time::Duration::from_millis(500),
                commands::execute_input(
                    &app,
                    &headers,
                    "admin",
                    &commands::Input {
                        id: 1,
                        room: Some("other".into()),
                        text,
                        markdown: false,
                    },
                ),
            )
            .await
            .unwrap()
            .unwrap();
        }
        let acknowledged = tokio::time::timeout(std::time::Duration::from_millis(500), request(
        &app, Some(&token), "POST", "/api/bot/v1/read",
        json!({"conversation_id":second,"through":seed.1["message"]["sequence"],"acknowledge_shared_unread":true}),
    )).await.unwrap();
        assert_eq!(acknowledged.0, StatusCode::OK);
        for text in [
            format!("/retract {deletion_id}"),
            "/clean -1 #other --dry-run".into(),
            "/clean -1 #other".into(),
        ] {
            tokio::time::timeout(
                std::time::Duration::from_millis(500),
                commands::execute_input(
                    &app,
                    &headers,
                    "admin",
                    &commands::Input {
                        id: 1,
                        room: Some("other".into()),
                        text,
                        markdown: false,
                    },
                ),
            )
            .await
            .unwrap()
            .unwrap();
        }

        assert!(app.engine.try_read().is_ok());
        sending.abort();
        assert!(sending.await.unwrap_err().is_cancelled());
        let (started, waiting) = tokio::sync::oneshot::channel();
        let metadata = tokio::task::spawn_blocking({
            let app = app.clone();
            move || {
                started.send(()).unwrap();
                app.engine()
                    .unwrap()
                    .execute(None, None, "/disable helper")
                    .unwrap();
            }
        });
        waiting.await.unwrap();
        tokio::task::yield_now().await;
        assert!(!metadata.is_finished());
        assert!(
            app.engine.try_read().is_ok(),
            "a waiting metadata writer held the engine guard"
        );
        hold.rollback().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), metadata)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(app.engine_read().unwrap().data.next_sequence, before + 1);
        let mut notified = false;
        while let Ok(change) = changes.try_recv() {
            if if ingress == 2 {
                matches!(change, web::Change::Metadata(_))
            } else {
                matches!(change, web::Change::Conversation(ref id) if id == &first)
            } {
                notified = true;
            }
        }
        assert!(notified, "cancelled transport lost committed notification");
        assert_eq!(
            app.engine_read()
                .unwrap()
                .history(
                    "admin",
                    if ingress == 2 {
                        "@direct:helper"
                    } else {
                        "support"
                    }
                )
                .unwrap()
                .messages
                .last()
                .unwrap()
                .text,
            "accepted work survives cancellation"
        );
        if ingress == 0 {
            app.engine()
                .unwrap()
                .execute(None, None, "/enable helper")
                .unwrap();
            app.engine()
                .unwrap()
                .execute(None, None, "/room add helper #support")
                .unwrap();
            let replay = send(
                &app,
                &token,
                "cancelled-http",
                json!({"conversation_id":first,"text":"accepted work survives cancellation"}),
            )
            .await;
            assert_eq!(replay.0, StatusCode::OK);
            assert_eq!(replay.1["replayed"], true);
            assert_eq!(app.engine_read().unwrap().data.next_sequence, before + 1);
        }
    }
}
