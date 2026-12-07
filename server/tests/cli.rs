#![allow(clippy::unwrap_used)]

use std::process::Command;

#[test]
fn informational_and_invalid_commands_do_not_open_data() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("unused data");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_chatd"))
            .args(args)
            .env("CHAT_DATA", &path)
            .output()
            .unwrap()
    };

    let version = run(&["--version"]);
    assert!(version.status.success());
    assert!(String::from_utf8_lossy(&version.stdout).starts_with("chatd "));
    assert!(run(&["transfer", "--help"]).status.success());
    for args in [
        &["migrte"][..],
        &["check", "--bind", "127.0.0.1:0"],
        &["--version", "extra"],
        &["serve", "--bind"],
        &["serve", "--bind", "bad-address"],
        &["migrate"],
    ] {
        let output = run(args);
        assert!(!output.status.success(), "{args:?}");
        assert!(!path.exists(), "{args:?} created a data directory");
    }
}
