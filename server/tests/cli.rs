#![allow(clippy::unwrap_used)]

use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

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
    assert!(run(&["export", "--help"]).status.success());
    for args in [
        &["migrte"][..],
        &["check", "--bind", "127.0.0.1:0"],
        &["export", "--bind", "127.0.0.1:0"],
        &["export", "a", "b"],
        &["--version", "extra"],
        &["serve", "--bind"],
        &["serve", "--config"],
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

fn spawn_chatd(data_dir: &Path, config_path: Option<&Path>) -> std::process::Child {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_chatd"));
    cmd.env_clear()
        .env("CHAT_DATA", data_dir)
        .env("CHAT_PRODUCTION", "0")
        .args(["serve", "--bind", "127.0.0.1:0"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(config) = config_path {
        cmd.env("CHAT_CONFIG", config);
    }
    cmd.spawn().unwrap()
}

fn wait_for_stdout_line(reader: &mut BufReader<impl std::io::Read>, needle: &str) -> String {
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut line = String::new();
    let mut found = None;
    while Instant::now() < deadline {
        line.clear();
        let read = reader.read_line(&mut line).unwrap();
        if read == 0 {
            break;
        }
        if line.contains(needle) {
            found = Some(line.clone());
            break;
        }
    }
    assert!(
        found.is_some(),
        "Did not observe {needle:?} in chatd stdout (last line: {line:?})"
    );
    found.unwrap()
}

#[cfg(unix)]
fn stop_chatd(child: &mut std::process::Child) {
    // Send SIGTERM via kill so chatd runs its graceful shutdown and SQLite checkpoint.
    let status = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let exit = child.wait().unwrap();
    assert!(exit.success(), "chatd exited with {exit}");
}

#[cfg(unix)]
#[test]
fn separated_config_and_data_dir_support_serve_check_and_export() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let etc_dir = root.path().join("etc-chat");
    let config_path = etc_dir.join("config.json");
    let var_dir = root.path().join("var-lib-chatd");

    let mut child = spawn_chatd(&var_dir, Some(&config_path));
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    wait_for_stdout_line(&mut stdout, "Chat server ready");

    // Create a user through the interactive console so SQLite has committed data.
    {
        let stdin = child.stdin.as_mut().unwrap();
        writeln!(stdin, "/user new alice a-long-password admin").unwrap();
        stdin.flush().unwrap();
    }
    wait_for_stdout_line(&mut stdout, "alice");

    // Configuration lives only in etc_dir as pretty-printed JSON; database lives only in var_dir.
    assert!(config_path.is_file());
    let written_config = std::fs::read_to_string(&config_path).unwrap();
    assert!(written_config.contains("\n  \""));
    assert!(written_config.ends_with('\n'));
    assert!(!var_dir.join("config.json").exists());
    assert!(var_dir.join("chat.sqlite").is_file());
    assert!(!etc_dir.join("chat.sqlite").exists());

    // Offline export must fail while chatd holds chat.lock and must not leave partial output.
    let blocked_export = root.path().join("blocked-export");
    let blocked = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "export",
            "--data-dir",
            var_dir.to_str().unwrap(),
            "--config",
            config_path.to_str().unwrap(),
            blocked_export.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!blocked.status.success());
    assert!(
        String::from_utf8_lossy(&blocked.stderr).contains("already using this data folder"),
        "{}",
        String::from_utf8_lossy(&blocked.stderr)
    );
    assert!(!blocked_export.exists());

    stop_chatd(&mut child);

    // Offline migrate and check accept separated --data-dir and --config.
    for subcommand in ["migrate", "check"] {
        let output = Command::new(env!("CARGO_BIN_EXE_chatd"))
            .env_clear()
            .args([
                subcommand,
                "--data-dir",
                var_dir.to_str().unwrap(),
                "--config",
                config_path.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{subcommand} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    // Export into a self-contained data/ backup directory.
    let backup_dir = root.path().join("backup-data");
    let exported = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "export",
            "--data-dir",
            var_dir.to_str().unwrap(),
            "--config",
            config_path.to_str().unwrap(),
            backup_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        exported.status.success(),
        "export failed: {}",
        String::from_utf8_lossy(&exported.stderr)
    );
    assert_eq!(
        std::fs::read(backup_dir.join("config.json")).unwrap(),
        std::fs::read(&config_path).unwrap()
    );
    assert!(backup_dir.join("chat.sqlite").is_file());
    assert!(!backup_dir.join("chat.sqlite-wal").exists());
    assert!(!backup_dir.join("chat.sqlite-shm").exists());
    assert!(!backup_dir.join("chat.lock").exists());
    assert_eq!(
        std::fs::metadata(&backup_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        std::fs::metadata(backup_dir.join("config.json"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(backup_dir.join("chat.sqlite"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );

    // The exported folder works directly as a standalone data/ directory.
    let check_backup = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args(["check", "--data-dir", backup_dir.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(
        check_backup.status.success(),
        "{}",
        String::from_utf8_lossy(&check_backup.stderr)
    );

    // Moving an existing data/ folder apart (config.json -> /etc/chat, rest -> /var/lib/chatd)
    // boots cleanly and preserves all accounts.
    let migrated_etc = root.path().join("migrated-etc-chat");
    let migrated_var = root.path().join("migrated-var-lib-chatd");
    std::fs::create_dir_all(&migrated_etc).unwrap();
    std::fs::create_dir_all(&migrated_var).unwrap();
    let migrated_config = migrated_etc.join("config.json");
    std::fs::copy(backup_dir.join("config.json"), &migrated_config).unwrap();
    std::fs::copy(
        backup_dir.join("chat.sqlite"),
        migrated_var.join("chat.sqlite"),
    )
    .unwrap();
    let mut migrated = spawn_chatd(&migrated_var, Some(&migrated_config));
    let mut migrated_stdout = BufReader::new(migrated.stdout.take().unwrap());
    wait_for_stdout_line(&mut migrated_stdout, "Chat server ready");
    {
        let stdin = migrated.stdin.as_mut().unwrap();
        writeln!(stdin, "/user ls").unwrap();
        stdin.flush().unwrap();
    }
    wait_for_stdout_line(&mut migrated_stdout, "alice");
    stop_chatd(&mut migrated);

    // Booting chatd directly from the exported folder preserves the account.
    let mut restored = spawn_chatd(&backup_dir, None);
    let mut restored_stdout = BufReader::new(restored.stdout.take().unwrap());
    wait_for_stdout_line(&mut restored_stdout, "Chat server ready");
    {
        let stdin = restored.stdin.as_mut().unwrap();
        writeln!(stdin, "/user ls").unwrap();
        stdin.flush().unwrap();
    }
    wait_for_stdout_line(&mut restored_stdout, "alice");
    stop_chatd(&mut restored);

    // Exporting into a non-empty directory or inside data_dir is rejected.
    let non_empty = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "export",
            "--data-dir",
            var_dir.to_str().unwrap(),
            "--config",
            config_path.to_str().unwrap(),
            backup_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!non_empty.status.success());
    assert!(
        String::from_utf8_lossy(&non_empty.stderr).contains("empty directory"),
        "{}",
        String::from_utf8_lossy(&non_empty.stderr)
    );

    let nested = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "export",
            "--data-dir",
            var_dir.to_str().unwrap(),
            "--config",
            config_path.to_str().unwrap(),
            var_dir.join("nested").to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!nested.status.success());

    // Omitting [directory] exports into a timestamped directory in the working directory.
    let cwd = tempfile::tempdir().unwrap();
    let default_export = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .current_dir(cwd.path())
        .env_clear()
        .env("CHAT_DATA", &var_dir)
        .env("CHAT_CONFIG", &config_path)
        .arg("export")
        .output()
        .unwrap();
    assert!(
        default_export.status.success(),
        "{}",
        String::from_utf8_lossy(&default_export.stderr)
    );
    let entries: Vec<_> = std::fs::read_dir(cwd.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(entries.len(), 1);
    let generated = &entries[0];
    assert!(
        generated
            .file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("chatd-export-")
    );
    assert!(generated.join("config.json").is_file());
    assert!(generated.join("chat.sqlite").is_file());
}

#[test]
fn export_rejects_postgres_backend_and_directory_config_path() {
    let root = tempfile::tempdir().unwrap();
    let data_dir = root.path().join("var-lib-chatd");
    std::fs::create_dir_all(&data_dir).unwrap();
    let pg_config = root.path().join("pg-config.json");
    std::fs::write(&pg_config, r#"{"database":{"backend":"postgres"}}"#).unwrap();

    let pg = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "export",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--config",
            pg_config.to_str().unwrap(),
            root.path().join("pg-backup").to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!pg.status.success());
    assert!(
        String::from_utf8_lossy(&pg.stderr).contains("pg_dump"),
        "{}",
        String::from_utf8_lossy(&pg.stderr)
    );
    assert!(!root.path().join("pg-backup").exists());

    let dir_config = Command::new(env!("CARGO_BIN_EXE_chatd"))
        .env_clear()
        .args([
            "serve",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--config",
            root.path().to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!dir_config.status.success());
    assert!(
        String::from_utf8_lossy(&dir_config.stderr).contains("is a directory"),
        "{}",
        String::from_utf8_lossy(&dir_config.stderr)
    );
}
