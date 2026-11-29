use super::*;
#[test]
fn size_units_round_trip_without_precision_loss_and_config_uses_readable_values() {
    for (value, bytes) in [
        ("1g", 1073741824),
        ("25m", 26214400),
        ("512K", 524288),
        ("513", 513),
    ] {
        assert_eq!(parse_byte_size(value).unwrap(), bytes);
        assert_eq!(parse_byte_size(&format_byte_size(bytes)).unwrap(), bytes);
    }
    for value in [
        "",
        "-1",
        "0",
        "1.5g",
        "1mb",
        "1g\n",
        "18446744073709551615g",
    ] {
        assert!(parse_byte_size(value).is_err(), "{value}");
    }
    let mut config = serde_json::to_value(Config::default()).unwrap();
    assert_eq!(config["media"]["max_size"], "25m");
    assert_eq!(config["media"]["user_quota"], "1g");
    config["media"]["max_size"] = "512k".into();
    config["media"]["user_quota"] = "1G".into();
    let parsed: Config = serde_json::from_value(config).unwrap();
    assert_eq!(parsed.media.max_size, 524288);
    assert_eq!(parsed.media.user_quota, 1073741824);
    parsed.media.validate().unwrap();
}
