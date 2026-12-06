use super::*;
#[test]
fn server_budgets_validate_before_ownership_and_preserve_invalid_config() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    for (name, maximum) in [
        ("max_http_connections", 16384),
        ("http_per_account", 256),
        ("io_jobs", 4096),
        ("password_jobs", 32),
        ("browser_sockets", 4096),
        ("bot_sockets", 4096),
        ("sockets_per_account", 64),
        ("header_timeout_seconds", 120),
        ("body_timeout_seconds", 120),
        ("write_timeout_seconds", 300),
        ("ordering_timeout_seconds", 120),
        ("request_timeout_seconds", 300),
    ] {
        for invalid in [0, maximum + 1] {
            let raw = serde_json::json!({"server":{name:invalid}}).to_string();
            std::fs::write(&path, &raw).unwrap();
            assert!(Config::read_database(dir.path()).is_err(), "{name}");
            assert!(Config::load(dir.path()).is_err(), "{name}");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
        }
    }
    std::fs::write(&path, r#"{"server":{"request_timeout_seconds":100}}"#).unwrap();
    assert!(Config::read_database(dir.path()).is_err());
    std::fs::write(&path, r#"{"server":{"io_job":2}}"#).unwrap();
    assert!(Config::read_database(dir.path()).is_err());
    std::fs::write(&path, "{}").unwrap();
    assert_eq!(
        Config::load(dir.path()).unwrap().server,
        ServerConfig::default()
    );
    let limits = ServerConfig {
        max_http_connections: 64,
        io_jobs: 12,
        password_jobs: 1,
        http_per_account: 3,
        browser_sockets: 16,
        bot_sockets: 8,
        sockets_per_account: 2,
        header_timeout_seconds: 10,
        body_timeout_seconds: 5,
        write_timeout_seconds: 20,
        request_timeout_seconds: 130,
        ordering_timeout_seconds: 2,
        ..Default::default()
    };
    std::fs::write(&path, serde_json::json!({"server":limits}).to_string()).unwrap();
    assert_eq!(Config::load(dir.path()).unwrap().server, limits);
    assert_eq!(Config::load(dir.path()).unwrap().server, limits);
}
#[test]
fn offline_session_lease_accepts_positive_durations() {
    assert_eq!(
        ServerConfig::default().offline_session_lease_seconds(),
        Ok(12 * 60 * 60)
    );
    for (duration, seconds) in [("30m", 1800), ("12h", 43200), ("7d", 604800)] {
        let config = ServerConfig {
            offline_session_lease: duration.into(),
            ..ServerConfig::default()
        };
        assert_eq!(config.offline_session_lease_seconds(), Ok(seconds));
    }
    for duration in ["0d", "-1h", "3", "7days", "18446744073709551615d"] {
        let config = ServerConfig {
            offline_session_lease: duration.into(),
            ..ServerConfig::default()
        };
        assert!(config.validate().is_err(), "{duration}");
    }
}

#[test]
fn client_metrics_sampling_validates_and_uses_mode_defaults() {
    let mut config = Config::default();
    assert_eq!(config.client_metrics_sample_percent(), 100);
    config.production = true;
    assert_eq!(config.client_metrics_sample_percent(), 5);
    let displayed: serde_json::Value = serde_json::from_str(&config.display().unwrap()).unwrap();
    assert_eq!(displayed["server"]["client_metrics_sample_percent"], 5);

    for percent in [0, 25, 100] {
        let config = Config::parse(
            format!(r#"{{"server":{{"client_metrics_sample_percent":{percent}}}}}"#).as_bytes(),
        )
        .unwrap();
        config.server.validate().unwrap();
        assert_eq!(config.client_metrics_sample_percent(), percent);
    }
    let config = Config::parse(br#"{"server":{"client_metrics_sample_percent":101}}"#).unwrap();
    assert!(
        config
            .server
            .validate()
            .unwrap_err()
            .contains("between 0 and 100")
    );
}

#[test]
fn postgres_pool_limits_are_bounded_and_rejected_before_config_is_saved() {
    for pool in [
        serde_json::json!({"min_readers":9,"max_readers":8}),
        serde_json::json!({"max_readers":0}),
        serde_json::json!({"max_writers":33}),
        serde_json::json!({"idle_timeout_seconds":0}),
        serde_json::json!({"idle_timeout_seconds":86401}),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.json");
        let bytes = serde_json::to_vec(
            &serde_json::json!({"database":{"backend":"postgres","postgres_pool":pool}}),
        )
        .unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(Config::read_database(directory.path()).is_err());
        assert!(Config::load(directory.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let selected: DatabaseConfig = serde_json::from_value(serde_json::json!({"backend":"postgres","postgres_pool":{"min_readers":0,"max_readers":3,"max_writers":2}})).unwrap();
    selected.validate().unwrap();
    assert_eq!(
        serde_json::to_value(selected).unwrap()["postgres_pool"]["max_readers"],
        3
    );
}
#[test]
fn history_cache_limits_validate_before_rewriting_and_round_trip_units() {
    for cache in [
        serde_json::json!({"max_bytes":"1k"}),
        serde_json::json!({"max_bytes":"2g"}),
        serde_json::json!({"max_messages":3}),
        serde_json::json!({"max_messages":100001}),
    ] {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.json");
        let bytes =
            serde_json::to_vec(&serde_json::json!({"database":{"history_cache":cache}})).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(Config::read_database(directory.path()).is_err());
        assert!(Config::load(directory.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let selected =
        Config::parse(br#"{"database":{"history_cache":{"max_bytes":"8m","max_messages":2000}}}"#)
            .unwrap();
    selected.server.validate().unwrap();
    let saved = serde_json::to_value(selected).unwrap();
    assert_eq!(saved["server"]["cache"]["history"]["max_bytes"], "8m");
    assert!(saved["database"].get("history_cache").is_none());
}
#[test]
fn duplicate_configuration_keys_are_rejected_before_migration_or_rewriting() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("config.json");
    for raw in [
        r#"{"server":{"io_jobs":8,"io_jobs":64}}"#,
        r#"{"server":{},"server":{}}"#,
        r#"{"server":{"cache":{"history":{"max_bytes":"8m","max_bytes":"32m"}}}}"#,
        r#"{"database":{"history_cache":{"max_bytes":"8m","max_bytes":"32m"}}}"#,
        r#"{"server":{"io_jobs":8,"io_\u006aobs":64}}"#,
    ] {
        std::fs::write(&path, raw).unwrap();
        let error = Config::read_database(directory.path()).unwrap_err();
        assert!(error.contains("Duplicate configuration key"), "{error}");
        assert!(Config::load(directory.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), raw.as_bytes());
    }
    let config = Config::parse(br#"{"database":{"history_cache":{"max_bytes":"8m"}},"server":{"cache":{"unread_entries":80}}}"#).unwrap();
    assert_eq!(config.server.cache.history.max_bytes, 8 * 1024 * 1024);
    assert_eq!(config.server.cache.unread_entries, 80);
}
#[test]
fn server_cache_settings_validate_migrate_and_preserve_invalid_files() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("config.json");
    for cache in [
        serde_json::json!({"history":{"max_bytes":"1k"}}),
        serde_json::json!({"history":{"max_messages":3}}),
        serde_json::json!({"history":{"max_pages":3}}),
        serde_json::json!({"history":{"max_pages":4097}}),
        serde_json::json!({"history":{"per_conversation":0}}),
        serde_json::json!({"unread_entries":3}),
        serde_json::json!({"snapshots":{"max_bytes":"2g"}}),
        serde_json::json!({"snapshots":{"max_entries":0}}),
        serde_json::json!({"unknown":1}),
    ] {
        let bytes = serde_json::to_vec(&serde_json::json!({"server":{"cache":cache}})).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        assert!(Config::read_database(directory.path()).is_err());
        assert!(Config::load(directory.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
    let legacy = br#"{"database":{"history_cache":{"max_bytes":"8m","max_messages":2000}}}"#;
    std::fs::write(&path, legacy).unwrap();
    let selected = Config::read_database(directory.path()).unwrap();
    let loaded = Config::load_for_database(directory.path(), &selected).unwrap();
    assert_eq!(loaded.server.cache.history.max_bytes, 8 * 1024 * 1024);
    assert_eq!(loaded.server.cache.unread_entries, 4096);
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert!(saved["database"].get("history_cache").is_none());
    assert_eq!(saved["server"]["cache"]["history"]["max_messages"], 2000);
    assert!(
        Config::parse(br#"{"database":{"history_cache":{}},"server":{"cache":{"history":{}}}}"#)
            .is_err()
    );
    let config = Config::parse(br#"{"server":{"cache":{"history":{"max_pages":20,"per_conversation":40},"unread_entries":80,"snapshots":{"max_bytes":"4m","max_entries":16}}}}"#).unwrap();
    config.server.validate().unwrap();
    assert_eq!(config.server.cache.history.max_pages, 20);
    assert_eq!(config.server.cache.snapshots.max_entries, 16);
}
#[test]
fn database_selection_defaults_legacy_configs_and_rejects_secrets_without_rewriting() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    assert_eq!(
        Config::read_database(dir.path()).unwrap().backend,
        DatabaseBackend::Sqlite
    );
    assert!(!path.exists());
    std::fs::write(&path, r#"{"max_messages":42}"#).unwrap();
    let before = std::fs::read(&path).unwrap();
    let selected = Config::read_database(dir.path()).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let config = Config::load_for_database(dir.path(), &selected).unwrap();
    assert_eq!(config.max_messages, 42);
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(saved["database"], serde_json::json!({"backend":"sqlite"}));
    for value in [
        serde_json::json!({"database":{"backend":"postgre"}}),
        serde_json::json!({"database":{"backend":"postgres","url":"secret-url"}}),
        serde_json::json!({"database":{"backend":"postgres","password":"secret-password"}}),
        serde_json::json!({"s3":{"access_key":"secret-key"}}),
        serde_json::json!({"s3":{"secret_key":"secret-key"}}),
        serde_json::json!({"s3":{"session_token":"secret-token"}}),
    ] {
        let raw = value.to_string();
        std::fs::write(&path, &raw).unwrap();
        assert!(Config::read_database(dir.path()).is_err());
        assert!(Config::load(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
}
#[test]
fn database_selection_change_during_startup_is_rejected_before_saving() {
    let dir = tempfile::tempdir().unwrap();
    let selected = Config::read_database(dir.path()).unwrap();
    let raw = r#"{"database":{"backend":"postgres"}}"#;
    let path = dir.path().join("config.json");
    std::fs::write(&path, raw).unwrap();
    assert!(Config::load_for_database(dir.path(), &selected).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    let selected = Config::read_database(dir.path()).unwrap();
    assert_eq!(selected.backend, DatabaseBackend::Postgres);
    let config = Config::load_for_database(dir.path(), &selected).unwrap();
    let display: serde_json::Value = serde_json::from_str(&config.display().unwrap()).unwrap();
    assert_eq!(
        display["database"],
        serde_json::json!({"backend":"postgres"})
    );
}
#[test]
fn external_avatar_hosts_and_direct_bot_trust_are_validated_before_saving() {
    for host in ["example.com", "www.gravatar.com", "127.0.0.1"] {
        assert!(valid_avatar_host(host));
    }
    for host in [
        "",
        "*.example.com",
        "https://example.com",
        "example.com:443",
        "user@example.com",
        "example.com/path",
        "EXAMPLE.com",
    ] {
        assert!(!valid_avatar_host(host), "{host}");
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    for value in [
        serde_json::json!({"avatar_hosts":["*.example.com"]}),
        serde_json::json!({"direct_bot_http":true,"trust":"203.0.113.1"}),
    ] {
        let raw = value.to_string();
        std::fs::write(&path, &raw).unwrap();
        assert!(Config::load(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
}
#[test]
fn unknown_configuration_fields_fail_without_rewriting() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    for raw in [
        r#"{"produciton":true}"#,
        r#"{"media":{"max_szie":123}}"#,
        r#"{"s3":{"buckte":"private"}}"#,
    ] {
        std::fs::write(&path, raw).unwrap();
        assert!(
            Config::load(dir.path())
                .err()
                .unwrap()
                .contains("unknown field")
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
}
#[test]
fn normalized_configuration_keeps_operator_formatting_and_file_identity() {
    let dir = tempfile::tempdir().unwrap();
    Config::load(dir.path()).unwrap();
    let path = dir.path().join("config.json");
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let raw = serde_json::to_vec(&value).unwrap();
    std::fs::write(&path, &raw).unwrap();
    let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
    Config::load(dir.path()).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), raw);
    assert_eq!(
        std::fs::metadata(&path).unwrap().modified().unwrap(),
        modified
    );
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}
#[test]
fn zero_limits_are_rejected_before_saving() {
    let dir = tempfile::tempdir().unwrap();
    for field in ["max_users", "max_rooms", "max_messages"] {
        std::fs::write(dir.path().join("config.json"), format!("{{\"{field}\":0}}")).unwrap();
        assert!(Config::load(dir.path()).is_err());
    }
}
#[test]
fn existing_configs_default_to_a_local_proxy() {
    let config: Config = serde_json::from_str(
        r#"{"bind":"127.0.0.1:3000","production":false,"origins":["http://localhost:3000"]}"#,
    )
    .unwrap();
    assert_eq!(config.trust.to_string(), "127.0.0.1");
    assert_eq!(config.max_messages, 1000);
    assert_eq!(config.set_real_ip_from.as_deref(), Some("X-Forwarded-For"));
    let partial: Config = serde_json::from_str(r#"{"production":false}"#).unwrap();
    assert_eq!(partial.bind, "127.0.0.1:3000");
    assert!(serde_json::from_str::<Config>(r#"{"trust":"not-an-ip"}"#).is_err());
}
#[test]
fn configuration_moves_with_data_folder() {
    let source = tempfile::tempdir().unwrap();
    let destination = tempfile::tempdir().unwrap();
    let original = Config {
        bind: "127.0.0.1:3456".into(),
        origins: vec!["https://chat.example.com".into()],
        production: true,
        direct_bot_http: true,
        trust: "10.0.0.2".parse().unwrap(),
        set_real_ip_from: Some("X-Real-IP".into()),
        base_url: "/commonroom/".into(),
        max_users: 8,
        max_rooms: 12,
        max_messages: 7,
        database: DatabaseConfig {
            backend: DatabaseBackend::Postgres,
            postgres_pool: None,
        },
        server: ServerConfig::default(),
        media: MediaConfig::default(),
        avatar_hosts: vec!["www.gravatar.com".into()],
        s3: None,
    };
    std::fs::write(
        source.path().join("config.json"),
        serde_json::to_vec(&original).unwrap(),
    )
    .unwrap();
    std::fs::copy(
        source.path().join("config.json"),
        destination.path().join("config.json"),
    )
    .unwrap();
    let restored = Config::load(destination.path()).unwrap();
    assert!(restored.production);
    assert_eq!(restored.direct_bot_http, original.direct_bot_http);
    assert_eq!(restored.avatar_hosts, original.avatar_hosts);
    assert_eq!(restored.bind, original.bind);
    assert_eq!(restored.origins, original.origins);
    assert_eq!(restored.trust, original.trust);
    assert_eq!(restored.set_real_ip_from, original.set_real_ip_from);
    assert_eq!(restored.base_url, original.base_url);
    assert_eq!(restored.max_users, 8);
    assert_eq!(restored.max_rooms, 12);
    assert_eq!(restored.max_messages, 7);
    assert_eq!(restored.database, original.database);
}
#[test]
fn base_url_is_normalized_and_safe_for_html_and_cookies() {
    assert_eq!(normalize_base_url("/").unwrap(), "/");
    assert_eq!(normalize_base_url("/commonroom").unwrap(), "/commonroom/");
    assert_eq!(normalize_base_url("/apps/chat/").unwrap(), "/apps/chat/");
    for invalid in [
        "",
        "//",
        "//evil",
        "/a//b",
        "/a/../b",
        "/a?x=1",
        "/a\"",
        "https://host/chat",
        "/a; Path=/",
    ] {
        assert!(normalize_base_url(invalid).is_err(), "{invalid}");
    }
}
#[test]
fn invalid_real_ip_header_is_rejected_without_rewriting_config() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["", "X Real IP", "X-Real-IP\r\nInjected"] {
        let raw = serde_json::json!({"set_real_ip_from": name}).to_string();
        let path = dir.path().join("config.json");
        std::fs::write(&path, &raw).unwrap();
        assert!(Config::load(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
}

#[test]
fn real_ip_header_defaults_on_first_start_and_can_be_disabled() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(
        Config::load(dir.path())
            .unwrap()
            .set_real_ip_from
            .as_deref(),
        Some("X-Forwarded-For")
    );
    let path = dir.path().join("config.json");
    std::fs::write(&path, r#"{"set_real_ip_from":null}"#).unwrap();
    assert!(Config::load(dir.path()).unwrap().set_real_ip_from.is_none());
    assert!(Config::load(dir.path()).unwrap().set_real_ip_from.is_none());
}

#[test]
fn origins_are_explicit_and_invalid_values_do_not_rewrite_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    for origin in [
        "null",
        "https://ui.example.com/",
        "https://ui.example.com/chat",
        "https://user@ui.example.com",
        "ftp://ui.example.com",
    ] {
        let raw = serde_json::json!({"origins":[origin]}).to_string();
        std::fs::write(&path, &raw).unwrap();
        assert!(Config::load(dir.path()).is_err(), "{origin}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
    std::fs::write(&path, r#"{"origins":["https://ui.example.com"]}"#).unwrap();
    assert_eq!(
        Config::load(dir.path()).unwrap().origins,
        ["https://ui.example.com"]
    );
    std::fs::write(&path, r#"{"origins":["*"]}"#).unwrap();
    let mut config = Config::load(dir.path()).unwrap();
    assert!(config.allows_origin("https://any.example.com"));
    assert!(config.allows_origin("http://localhost:5173"));
    config.production = true;
    assert!(config.allows_origin("https://another.example.com"));
    for origin in [
        "null",
        "*",
        "http://ui.example.com",
        "https://ui.example.com/",
        "https://ui.example.com/path",
        "https://user@ui.example.com",
    ] {
        assert!(!config.allows_origin(origin), "{origin}");
    }
}

#[test]
fn production_preserves_every_configured_origin_and_wildcard_on_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    for origins in [
        vec!["https://one.example.com", "https://two.example.com"],
        vec!["*"],
    ] {
        std::fs::write(
            &path,
            serde_json::json!({"production":true,"origins":origins}).to_string(),
        )
        .unwrap();
        for _ in 0..2 {
            let config = Config::load(dir.path()).unwrap();
            assert_eq!(config.origins, origins);
            assert!(config.allows_origin("https://one.example.com"));
            assert!(config.allows_origin("https://two.example.com"));
            assert!(!config.allows_origin("http://one.example.com"));
        }
    }
}
