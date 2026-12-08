use super::*;
fn builds(engine: &Engine) -> u64 {
    engine.read_model.builds.load(Ordering::Relaxed)
}
fn projections(engine: &Engine, user: &str) -> serde_json::Value {
    let browser = engine.snapshot_plan(user).unwrap().finish().unwrap().0;
    let mut browser = serde_json::to_value(browser).unwrap();
    // An explicit cold-cache rebuild advances this opaque synchronization stamp.
    browser.as_object_mut().unwrap().remove("color_version");
    browser
}
#[test]
fn temporary_sudo_projections_never_reuse_or_publish_persisted_authority_templates() {
    let mut engine = super::super::tests::engine();
    for permission in ["/sudo", "x:command.sudo"] {
        engine
            .execute(None, None, &format!("/grant bob @global {permission}"))
            .unwrap();
    }
    let original = projections(&engine, "bob");
    let stamp = engine.snapshot_stamp("bob", None).unwrap();
    let built = builds(&engine);
    for reject in [false, true] {
        let result = engine.with_command_authority(Some("bob"), None, true, |engine| {
            let elevated = projections(engine, "bob");
            assert!(
                elevated["groups"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|group| group == "su")
            );
            assert!(engine.snapshot_stamp("bob", None).unwrap() != stamp);
            if reject {
                Err("injected rejection".into())
            } else {
                Ok(())
            }
        });
        assert_eq!(result.is_err(), reject);
        assert_eq!(projections(&engine, "bob"), original);
        assert!(engine.snapshot_stamp("bob", None).unwrap() == stamp);
        assert_eq!(builds(&engine), built);
    }
}
#[test]
fn messages_sessions_presence_and_reads_reuse_metadata_and_refresh_exact_content() {
    let mut engine = super::super::tests::engine();
    let before = projections(&engine, "bob");
    assert_eq!(builds(&engine), 1);
    let metadata = engine.read_model.revision;
    engine
        .execute(Some("alice"), Some("lobby"), "new content")
        .unwrap();
    engine
        .login("cookie".into(), "bob", "test-hash", None)
        .unwrap();
    engine.connect("alice");
    let latest = projections(&engine, "bob");
    assert_eq!(builds(&engine), 1);
    assert_eq!(engine.read_model.revision, metadata);
    assert_ne!(before, latest);
    assert_eq!(latest["rooms"][0]["messages"][0]["text"], "new content");
    assert_eq!(latest["unread"]["lobby"]["count"], 1);
    let through = engine.data.next_sequence;
    engine.mark_read("bob", "lobby", through).unwrap();
    let read = projections(&engine, "bob");
    assert_eq!(read["unread"]["lobby"]["count"], 0);
    assert_eq!(builds(&engine), 1);
    // Compare reused projections with a completely cold authorized build.
    engine.read_model.advance();
    assert_eq!(projections(&engine, "bob"), read);
    assert_eq!(builds(&engine), 2);
}
#[test]
fn browser_snapshots_skip_history_reads_for_empty_conversations() {
    let mut engine = super::super::tests::engine();
    engine.execute(None, None, "/room new empty").unwrap();
    engine.execute(None, None, "/room add bob #empty").unwrap();
    engine
        .execute(Some("alice"), Some("lobby"), "latest message")
        .unwrap();

    let reads = || {
        let stats = engine.history_store().stats().unwrap();
        stats["hits"].as_u64().unwrap() + stats["misses"].as_u64().unwrap()
    };
    let before = reads();
    let (snapshot, complete) = engine.snapshot_plan("bob").unwrap().finish().unwrap();
    assert!(complete);
    assert_eq!(reads() - before, 1);
    assert_eq!(snapshot.unread["empty"].through, 0);
    assert_eq!(snapshot.unread["lobby"].count, 1);
    let empty = snapshot
        .rooms
        .iter()
        .find(|room| room.name == "empty")
        .unwrap();
    assert!(empty.messages.is_empty());
    let lobby = snapshot
        .rooms
        .iter()
        .find(|room| room.name == "lobby")
        .unwrap();
    assert_eq!(lobby.messages[0].text, "latest message");
}

#[test]
fn policy_renames_profiles_private_creation_and_recovery_invalidate_templates() {
    let mut engine = super::super::tests::engine();
    projections(&engine, "bob");
    engine
        .execute(None, None, "/revoke bob user #lobby")
        .unwrap();
    let denied = projections(&engine, "bob");
    assert!(denied["rooms"].as_array().unwrap().is_empty());
    assert_eq!(builds(&engine), 2);
    engine
        .execute(None, None, "/grant bob user #lobby")
        .unwrap();
    engine
        .execute(None, None, "/rename room lobby renamed")
        .unwrap();
    engine
        .execute(None, None, "/rename user bob robert")
        .unwrap();
    let renamed = projections(&engine, "robert");
    assert_eq!(renamed["username"], "robert");
    assert_eq!(renamed["rooms"][0]["name"], "renamed");
    engine
        .execute(Some("alice"), None, "/tell robert direct")
        .unwrap();
    let direct = projections(&engine, "robert");
    assert_eq!(direct["direct"][0]["text"], "direct");
    engine.set_avatar_hosts(["example.com".into()].into());
    engine
        .set_avatar("alice", Some("https://example.com/a".into()), false)
        .unwrap();
    assert_eq!(
        projections(&engine, "robert")["avatars"]["alice"],
        "https://example.com/a"
    );
    engine.set_avatar_hosts(BTreeSet::new());
    assert!(
        projections(&engine, "robert")["avatars"]
            .get("alice")
            .is_none()
    );
    let built = builds(&engine);
    engine.restore_command_state(engine.revision, None).unwrap();
    projections(&engine, "robert");
    assert_eq!(builds(&engine), built + 1);
    engine.execute(None, None, "/disable robert").unwrap();
    assert!(engine.snapshot_plan("robert").is_none());
}
#[test]
fn metadata_cache_bounds_profiles_bytes_and_replacement_without_retained_history() {
    let engine = super::super::tests::engine();
    let plan = engine.snapshot_plan("bob").unwrap();
    assert!(
        plan.snapshot
            .rooms
            .iter()
            .all(|room| room.messages.is_empty())
    );
    assert!(plan.snapshot.unread.is_empty());
    let mut cache = Cache::default();
    for index in 0..MAX_PROFILES + 1 {
        cache.insert(index.to_string(), plan.clone(), 1024);
    }
    assert_eq!(cache.entries.len(), MAX_PROFILES);
    assert!(cache.get("0").is_none());
    cache.insert("large".into(), plan.clone(), MAX_BYTES);
    assert_eq!(cache.entries.len(), 1);
    assert_eq!(cache.bytes, MAX_BYTES);
    cache.insert("large".into(), plan.clone(), 1024);
    assert_eq!(cache.bytes, 1024);
    cache.insert("oversize".into(), plan, MAX_BYTES + 1);
    assert_eq!(cache.entries.len(), 1);
}
#[test]
fn profile_edits_reuse_authorized_templates_and_match_cold_snapshots() {
    let mut engine = super::super::tests::engine();
    engine.set_avatar_hosts(["example.com".into()].into());
    projections(&engine, "bob");
    let built = builds(&engine);
    engine
        .set_avatar("alice", Some("https://example.com/first".into()), false)
        .unwrap();
    let updated = projections(&engine, "bob");
    assert_eq!(updated["avatars"]["alice"], "https://example.com/first");
    assert_eq!(
        builds(&engine),
        built,
        "profile writes must not rebuild authority templates"
    );
    engine
        .execute(
            None,
            None,
            "/user set @all avatar https://example.com/bulk @global",
        )
        .unwrap();
    let bulk = projections(&engine, "bob");
    assert_eq!(bulk["avatars"]["alice"], "https://example.com/bulk");
    assert_eq!(builds(&engine), built);
    engine.read_model.advance();
    assert_eq!(projections(&engine, "bob"), bulk);
    engine.execute(None, None, "/room kick bob #lobby").unwrap();
    assert!(
        projections(&engine, "bob")["rooms"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn browser_and_conversation_plans_share_display_names_until_metadata_changes() {
    let mut engine = super::super::tests::engine();
    engine.set_avatar_hosts(["example.com".into()].into());
    let original = engine.snapshot_plan("bob").unwrap();
    let lobby = engine.data.rooms["lobby"].id.clone();
    let conversation = engine.conversation_plan("alice", &lobby).unwrap().unwrap();
    let other_viewer = engine.snapshot_plan("alice").unwrap();
    assert!(Arc::ptr_eq(
        &original.display_names,
        &conversation.display_names
    ));
    assert!(Arc::ptr_eq(
        &original.display_names,
        &other_viewer.display_names
    ));
    engine
        .set_avatar("alice", Some("https://example.com/avatar".into()), false)
        .unwrap();
    let warm = engine.snapshot_plan("bob").unwrap();
    assert!(Arc::ptr_eq(&original.display_names, &warm.display_names));
    assert_eq!(
        original.snapshot.display_name_version,
        warm.snapshot.display_name_version
    );

    engine
        .execute(None, None, "/user set alice displayname Ally @global")
        .unwrap();
    let updated = engine.snapshot_plan("bob").unwrap().finish().unwrap().0;
    assert_ne!(
        updated.display_name_version,
        warm.snapshot.display_name_version
    );
    assert_eq!(updated.display_names["alice"], "Ally");
    let original_frame = conversation.finish().unwrap();
    assert_eq!(
        original_frame["message_display_names"]["version"],
        warm.snapshot.display_name_version
    );
}

#[test]
fn media_visibility_ignores_cursors_but_rechecks_history() {
    let mut engine = super::super::tests::engine();
    engine
        .execute(Some("alice"), Some("lobby"), "visible author")
        .unwrap();
    let watched = BTreeSet::from([engine.data.rooms["lobby"].id.clone()]);
    let before = engine.delivery_stamp("bob", &watched, false).unwrap();
    let through = engine
        .history("bob", "lobby")
        .unwrap()
        .messages
        .last()
        .unwrap()
        .sequence;
    engine.mark_read("bob", "lobby", through).unwrap();
    let after_read = engine.delivery_stamp("bob", &watched, false).unwrap();
    assert!(before != after_read);
    assert!(before.same_media_authority(&after_read));
    engine
        .execute(Some("alice"), Some("lobby"), "new history")
        .unwrap();
    let after = engine.delivery_stamp("bob", &watched, false).unwrap();
    assert!(!before.same_media_authority(&after));
}

#[test]
fn media_history_stamp_ignores_unrelated_conversations_but_fences_its_witness() {
    let mut engine = super::super::tests::engine();
    engine.execute(None, None, "/room new unrelated").unwrap();
    engine
        .execute(None, None, "/room add bob #unrelated")
        .unwrap();
    let witness = engine.data.rooms["lobby"].id.clone();
    let watched = [witness.clone(), engine.data.rooms["unrelated"].id.clone()].into();
    let mut before = engine.delivery_stamp("bob", &watched, false).unwrap();
    before.restrict_history(&[witness.clone()].into());
    engine
        .execute(None, Some("unrelated"), "unrelated traffic")
        .unwrap();
    let current = engine
        .delivery_stamp("bob", &[witness.clone()].into(), false)
        .unwrap();
    assert!(before.same_media_authority(&current));
    engine
        .execute(Some("alice"), Some("lobby"), "witness traffic")
        .unwrap();
    let current = engine
        .delivery_stamp("bob", &[witness].into(), false)
        .unwrap();
    assert!(!before.same_media_authority(&current));
}
