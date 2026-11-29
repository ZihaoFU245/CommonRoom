use super::*;
#[test]
fn invalid_media_policy_does_not_rewrite_configuration() {
    let dir = tempfile::tempdir().unwrap();
    for media in [
        serde_json::json!({"authorization_lease_seconds":0}),
        serde_json::json!({"authorization_lease_seconds":86401}),
        serde_json::json!({"max_age":0}),
        serde_json::json!({"max_age":-2}),
        serde_json::json!({"max_size":0}),
        serde_json::json!({"pending_ttl":60}),
        serde_json::json!({"cleanup_interval":0}),
        serde_json::json!({"cleanup_batch":0}),
        serde_json::json!({"pending_limit":0}),
        serde_json::json!({"allocations_per_minute":0}),
        serde_json::json!({"user_quota":1}),
        serde_json::json!({"library_limit":0}),
        serde_json::json!({"library_owned_limit":10001}),
        serde_json::json!({"library_recent_limit":101}),
        serde_json::json!({"library_cleanup_bytes":0}),
        serde_json::json!({"library_cleanup_objects":0}),
    ] {
        let raw = serde_json::json!({"media":media}).to_string();
        let path = dir.path().join("config.json");
        std::fs::write(&path, &raw).unwrap();
        assert!(Config::load(dir.path()).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), raw);
    }
    assert_eq!(MediaConfig::default().authorization_lease_seconds, 900);
    let custom: Config =
        serde_json::from_value(serde_json::json!({"media":{"authorization_lease_seconds":600}}))
            .unwrap();
    custom.media.validate().unwrap();
    let value = serde_json::to_value(&custom).unwrap();
    assert_eq!(value["media"]["authorization_lease_seconds"], 600);
    let valid:Config=serde_json::from_value(serde_json::json!({"media":{"max_age":-1},"s3":{"endpoint":"https://account.r2.cloudflarestorage.com","bucket":"private","region":"auto","path_style":true}})).unwrap();
    valid.media.validate().unwrap();
    let restored: Config = serde_json::from_str(&valid.display().unwrap()).unwrap();
    assert_eq!(restored.s3.unwrap().region, "auto");
}
