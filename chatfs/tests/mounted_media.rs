//! Run only against a disposable bot mount. This uploads files and sends messages.
#![allow(clippy::expect_used)]

use std::path::PathBuf;
use std::process::Command;

#[test]
#[ignore = "requires CHATFS_TEST_ROOM in a disposable bot mount with library and upload access"]
fn upload_then_publish() -> Result<(), Box<dyn std::error::Error>> {
    let room = PathBuf::from(std::env::var("CHATFS_TEST_ROOM")?).canonicalize()?;
    let quota = room.parent().expect("top-level room").join("server/media");
    let usage = || -> Result<u64, Box<dyn std::error::Error>> {
        let data: serde_json::Value = serde_json::from_slice(&std::fs::read(&quota)?)?;
        Ok(data["usage"].as_u64().expect("numeric usage"))
    };
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("example.txt");
    std::fs::write(&file, "hello")?;
    let before = usage()?;
    let bad = Command::new(room.join("upload"))
        .arg(&file)
        .arg(temp.path().join("missing"))
        .output()?;
    assert!(!bad.status.success());
    assert_eq!(usage()?, before);
    let upload = Command::new(room.join("upload")).arg(&file).output()?;
    assert!(
        upload.status.success(),
        "{}",
        String::from_utf8_lossy(&upload.stderr)
    );
    let markdown = String::from_utf8(upload.stdout)?;
    assert!(markdown.starts_with("[example.txt](") && markdown.trim_end().ends_with("/file)"));
    assert_eq!(usage()?, before + 5);
    let sent = Command::new(room.join("send"))
        .arg(markdown.trim_end())
        .output()?;
    assert!(
        sent.status.success(),
        "{}",
        String::from_utf8_lossy(&sent.stderr)
    );
    let path = PathBuf::from(String::from_utf8(sent.stdout)?.trim());
    assert!(path.starts_with(room.join("messages")));
    assert_eq!(
        std::fs::read_to_string(path.join("body"))?,
        markdown.trim_end()
    );
    assert_eq!(usage()?, before + 5);
    Ok(())
}
