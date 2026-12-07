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

#[test]
fn occupied_listener_does_not_initialize_the_data_directory() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("unused data");
    let output = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .env("CHAT_DATA", &path)
        .args([
            "--bind",
            &listener.local_addr().unwrap().to_string(),
            "--origin",
            "https://chat.example.com",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.to_lowercase().contains("already in use"), "{error}");
    assert!(!path.exists());
}
