//! FUSE session lifecycle.
//!
//! The FUSE dispatch loop runs on a dedicated OS thread. `Session::new` is
//! called first, off the async runtime, so mounting errors are reported before
//! the daemon claims to be running. The async side then waits for an external
//! unmount or a termination signal.

use std::path::{Path, PathBuf};
use std::time::Duration;

use fuser::{Config as FuseConfig, MountOption, Session, SessionACL};

use crate::error::{Error, Result};
use crate::fs::ChatFs;

const UNMOUNT_JOIN_TIMEOUT: Duration = Duration::from_secs(5);
const SOURCE_PREFIX: &str = "chatfs:";

#[cfg(target_os = "linux")]
const MOUNT_HINT: &str = " (is /dev/fuse present and accessible?)";
#[cfg(target_os = "macos")]
const MOUNT_HINT: &str = " (is macFUSE 5.5 or later installed and its FSKit extension enabled?)";

fn options(fs: &ChatFs) -> FuseConfig {
    let config = fs.config();
    let mut options = vec![
        MountOption::FSName(format!("{SOURCE_PREFIX}{}", config.instance)),
        MountOption::DefaultPermissions,
    ];
    #[cfg(target_os = "linux")]
    options.push(MountOption::Subtype("chatfs".to_owned()));
    if config.read_only {
        options.push(MountOption::RO);
    }
    let mut fuse = FuseConfig::default();
    fuse.mount_options = options;
    fuse.acl = if config.allow_other {
        SessionACL::All
    } else if config.allow_root {
        SessionACL::RootAndOwner
    } else {
        SessionACL::Owner
    };
    // Keep Linux's existing worker count and use the macOS backend's default.
    if cfg!(target_os = "linux") {
        fuse.n_threads = Some(4);
    }
    fuse
}

pub(super) fn check_mountpoint(path: &Path, allow_stale: bool) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    // Resolve parent aliases such as /tmp without traversing a potentially
    // disconnected filesystem at the final component.
    let path = match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => parent.canonicalize().map_or(path.clone(), |p| p.join(name)),
        _ => path,
    };
    if check_existing_mount(&path, allow_stale)? {
        return Ok(path);
    }
    let resolved = path.canonicalize().unwrap_or_else(|_| path.clone());
    if resolved != path && check_existing_mount(&resolved, allow_stale)? {
        return Ok(resolved);
    }
    prepare(&resolved)?;
    Ok(resolved.canonicalize()?)
}

fn check_existing_mount(mountpoint: &Path, allow_stale: bool) -> Result<bool> {
    let Some(mount) = fuse_mount_at(mountpoint)? else {
        return Ok(false);
    };
    if allow_stale && mount.is_disconnected_chatfs() {
        return Ok(true);
    }
    Err(Error::conflict(format!(
        "mountpoint `{}` already has a filesystem mounted on it{}",
        mountpoint.display(),
        mount.conflict_hint(),
    )))
}

pub async fn run(fs: ChatFs) -> Result<()> {
    let mountpoint = fs.mountpoint().to_path_buf();
    if check_existing_mount(&mountpoint, fs.config().allow_stale)? {
        tracing::warn!(path = %mountpoint.display(), "detaching a disconnected ChatFS mount");
        unmount(&mountpoint);
        if fuse_mount_at(&mountpoint)?.is_some() {
            return Err(Error::Mount(format!(
                "could not detach stale mount at {}",
                mountpoint.display()
            )));
        }
    }
    prepare(&mountpoint)?;
    let fuse_config = options(&fs);

    // Constructing the session mounts the filesystem and performs the FUSE
    // handshake. Doing it in a blocking task keeps a slow or unavailable FUSE
    // device from stalling a Tokio worker.
    let session_fs = fs.clone();
    let session_path = mountpoint.clone();
    let mut session =
        tokio::task::spawn_blocking(move || Session::new(session_fs, &session_path, &fuse_config))
            .await
            .map_err(|error| Error::Mount(format!("mount worker failed: {error}")))?
            .map_err(|error| {
                let hint = if error.kind() == std::io::ErrorKind::NotFound {
                    MOUNT_HINT
                } else {
                    ""
                };
                Error::Mount(format!("{}: {error}{hint}", mountpoint.display()))
            })?;

    let mut unmounter = session.unmount_callable();
    let (finished_tx, mut finished_rx) = tokio::sync::oneshot::channel();
    let thread = std::thread::Builder::new()
        .name("chatfs-fuse".to_owned())
        .spawn(move || {
            let result = session.run();
            let _ = finished_tx.send(result);
        })
        .map_err(|error| Error::Mount(format!("cannot start FUSE thread: {error}")))?;

    let recovery = (!fs.config().read_only && !fs.inner.api.is_user())
        .then(|| tokio::spawn(super::actions::recover_pending(fs.clone())));
    let shutdown = tokio::select! {
        result = &mut finished_rx => Ok(result),
        signal = shutdown_signal() => Err((signal, false)),
        () = authentication_ended(&fs) => Err(("authentication ended", true)),
    };
    let (finished, auth_error) = match shutdown {
        Ok(result) => (Ok(result), false),
        Err((reason, auth_error)) => {
            tracing::info!(reason, "unmounting chatfs");
            if let Err(error) = unmounter.unmount() {
                tracing::warn!(%error, "session unmount failed");
                #[cfg(target_os = "linux")]
                unmount(&mountpoint);
                #[cfg(target_os = "macos")]
                if event_socket_target(&mountpoint).as_deref()
                    == Some(super::control::event_socket_path(fs.runtime_dir()).as_path())
                {
                    unmount(&mountpoint);
                }
            }
            let finished = tokio::time::timeout(UNMOUNT_JOIN_TIMEOUT, &mut finished_rx)
                .await
                .map_err(|_| {
                    Error::Mount(format!(
                        "mountpoint `{}` is still busy after unmount",
                        mountpoint.display()
                    ))
                });
            (finished, auth_error)
        }
    };
    if let Some(recovery) = recovery {
        recovery.abort();
    }
    let finished = finished?;
    thread
        .join()
        .map_err(|_| Error::Mount("FUSE thread panicked".to_owned()))?;
    if auth_error {
        return Err(Error::Authentication);
    }
    finished
        .map_err(|_| Error::Mount("FUSE thread stopped unexpectedly".to_owned()))?
        .map_err(|error| Error::Mount(format!("FUSE session failed: {error}")))
}

async fn authentication_ended(fs: &ChatFs) {
    if let Some(browser) = &fs.inner.api.browser {
        let mut expires = browser.expires.subscribe();
        loop {
            let remaining = std::time::Duration::from_secs(
                (*expires.borrow_and_update()).saturating_sub(crate::api::types::unix_seconds()),
            );
            if remaining.is_zero() {
                browser.revoked.cancel();
                return;
            }
            tokio::select! {
                () = browser.revoked.cancelled() => return,
                _ = expires.changed() => {}
                () = tokio::time::sleep(remaining.min(Duration::from_secs(30))) => {}
            }
        }
    }
    if let Some(bot) = &fs.inner.api.bot {
        let mut expires = bot.expires.subscribe();
        loop {
            if bot.revoked.is_cancelled() {
                return;
            }
            let current_expiry = *expires.borrow_and_update();
            if !bot.has_issuer()
                && let Some(expiry) = current_expiry
            {
                let remaining = std::time::Duration::from_secs(
                    expiry.saturating_sub(crate::api::types::unix_seconds()),
                );
                if remaining.is_zero() {
                    bot.revoked.cancel();
                    return;
                }
                tokio::select! {
                    () = bot.revoked.cancelled() => return,
                    _ = expires.changed() => {}
                    () = tokio::time::sleep(remaining.min(Duration::from_secs(30))) => {}
                }
                continue;
            }
            tokio::select! {
                () = bot.revoked.cancelled() => return,
                _ = expires.changed() => {}
            }
        }
    }
    std::future::pending().await
}

struct FuseMount {
    path: PathBuf,
    #[cfg(target_os = "linux")]
    chatfs: bool,
    #[cfg(target_os = "macos")]
    fskit: bool,
    #[cfg(target_os = "macos")]
    source: String,
}

impl FuseMount {
    #[cfg(target_os = "linux")]
    fn is_disconnected_chatfs(&self) -> bool {
        self.chatfs
            && std::fs::metadata(&self.path)
                .is_err_and(|error| error.raw_os_error() == Some(libc::ENOTCONN))
    }

    #[cfg(target_os = "macos")]
    fn is_disconnected_chatfs(&self) -> bool {
        // FSKit assigns an opaque source to every volume. Once the daemon is
        // gone there is no event socket link to confirm who mounted it.
        false
    }

    fn conflict_hint(&self) -> &'static str {
        #[cfg(target_os = "macos")]
        if self.fskit {
            return "; use umount first if this is a stale ChatFS volume";
        }
        ""
    }
}

fn fuse_mount_at(mountpoint: &Path) -> Result<Option<FuseMount>> {
    Ok(fuse_mounts()?
        .into_iter()
        .rfind(|mount| mount.path == mountpoint))
}

#[cfg(target_os = "linux")]
pub(super) fn find_mountpoint(path: &Path) -> Option<PathBuf> {
    fuse_mounts()
        .ok()?
        .into_iter()
        .filter(|mount| mount.chatfs && path.starts_with(&mount.path))
        .map(|mount| mount.path)
        .max_by_key(|mount| mount.components().count())
}

#[cfg(target_os = "macos")]
pub(super) fn find_mountpoint(path: &Path) -> Option<PathBuf> {
    let mount = fuse_mounts()
        .ok()?
        .into_iter()
        .filter(|mount| path.starts_with(&mount.path))
        .max_by_key(|mount| mount.path.components().count())?;
    if mount.fskit && event_socket_target(&mount.path).is_some() {
        return Some(mount.path);
    }
    None
}

#[cfg(target_os = "macos")]
fn event_socket_target(mountpoint: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};

    // FSKit gives volumes a macfuse:// source, so identify this filesystem
    // by the root link to its mount-specific private event socket.
    let target = std::fs::read_link(mountpoint.join("events.sock")).ok()?;
    let dir = target.parent()?;
    let uid = rustix::process::geteuid().as_raw();
    let expected = crate::fs::state::runtime_directory(mountpoint, uid);
    if !target.is_absolute()
        || expected.file_name()? != dir.file_name()?
        || target.file_name()? != "events.sock"
    {
        return None;
    }
    let dir_meta = std::fs::symlink_metadata(dir).ok()?;
    let socket_meta = std::fs::symlink_metadata(&target).ok()?;
    if !dir_meta.is_dir()
        || dir_meta.uid() != uid
        || dir_meta.mode() & 0o077 != 0
        || !socket_meta.file_type().is_socket()
        || socket_meta.uid() != uid
    {
        return None;
    }
    Some(target)
}

#[cfg(target_os = "linux")]
fn fuse_mounts() -> std::io::Result<Vec<FuseMount>> {
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo")?;
    Ok(mountinfo
        .lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let path = left.split_whitespace().nth(4)?;
            let fstype = right.split_whitespace().next()?;
            fstype.starts_with("fuse").then(|| FuseMount {
                path: PathBuf::from(super::decode_mountinfo(path)),
                chatfs: fstype == "fuse.chatfs",
            })
        })
        .collect())
}

#[cfg(target_os = "macos")]
fn fuse_mounts() -> std::io::Result<Vec<FuseMount>> {
    let output = std::process::Command::new("/sbin/mount").output()?;
    if !output.status.success() {
        return Err(std::io::Error::other(format!(
            "cannot list mounted filesystems: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(parse_macos_mount)
        .collect())
}

#[cfg(target_os = "macos")]
fn parse_macos_mount(line: &str) -> Option<FuseMount> {
    let (source, target) = line.split_once(" on /")?;
    let (path, options) = target.strip_suffix(')')?.rsplit_once(" (")?;
    let filesystem = options.split(',').next()?;
    Some(FuseMount {
        path: Path::new("/").join(path),
        fskit: filesystem == "macfuse" && source.starts_with("macfuse://"),
        source: source.to_owned(),
    })
}

fn prepare(mountpoint: &Path) -> Result<()> {
    if !mountpoint.exists() {
        std::fs::create_dir_all(mountpoint).map_err(|error| {
            Error::invalid(format!(
                "cannot create mountpoint `{}`: {error}",
                mountpoint.display()
            ))
        })?;
    }
    if !mountpoint.is_dir() {
        return Err(Error::invalid(format!(
            "mountpoint `{}` is not a directory",
            mountpoint.display()
        )));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn unmount(mountpoint: &Path) {
    match rustix::mount::unmount(mountpoint, rustix::mount::UnmountFlags::empty()) {
        Ok(()) => return,
        Err(error) => {
            tracing::warn!(%error, path = %mountpoint.display(), "normal unmount failed; detaching");
        }
    }
    if let Err(error) = rustix::mount::unmount(mountpoint, rustix::mount::UnmountFlags::DETACH) {
        tracing::debug!(%error, path = %mountpoint.display(), "direct detach failed");
        if !std::process::Command::new("fusermount3")
            .arg("-uz")
            .arg("--")
            .arg(mountpoint)
            .status()
            .is_ok_and(|status| status.success())
        {
            tracing::warn!(path = %mountpoint.display(), "unmount failed");
        }
    }
}

#[cfg(target_os = "macos")]
pub fn unmount(mountpoint: &Path) {
    let Ok(path) = std::path::absolute(mountpoint) else {
        tracing::warn!(path = %mountpoint.display(), "cannot resolve mountpoint for unmount");
        return;
    };
    let unmount = |options: &[&str]| {
        std::process::Command::new("/sbin/umount")
            .args(options)
            .arg(&path)
            .status()
            .is_ok_and(|status| status.success())
    };
    let original = fuse_mount_at(&path).ok().flatten();
    if !unmount(&[]) {
        if !original.is_some_and(|original| {
            fuse_mount_at(&path)
                .ok()
                .flatten()
                .is_some_and(|mount| mount.source == original.source)
        }) {
            return;
        }
        tracing::warn!(path = %path.display(), "normal unmount failed; trying forced unmount");
        if !unmount(&["-f"]) {
            tracing::warn!(path = %path.display(), "unmount failed");
        }
    }
}

pub fn unmount_path(mountpoint: &Path) {
    unmount(mountpoint);
}

async fn shutdown_signal() -> &'static str {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "SIGINT",
            _ = async {
                match terminate.as_mut() {
                    Some(signal) => {
                        signal.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            } => "SIGTERM",
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
        "shutdown"
    }
}

#[cfg(all(test, target_os = "macos"))]
#[allow(clippy::expect_used)]
mod tests {
    use std::os::unix::fs::{PermissionsExt as _, symlink};
    use std::os::unix::net::UnixListener;

    use super::*;

    #[test]
    fn distinguishes_fskit_volumes_and_preserves_mount_path() {
        let mount = parse_macos_mount(
            "macfuse://UUID on /private/tmp/ChatFS (work) on /archive (macfuse, fskit)",
        )
        .expect("ChatFS mount");
        assert_eq!(
            mount.path,
            Path::new("/private/tmp/ChatFS (work) on /archive")
        );
        assert!(mount.fskit);

        let apfs =
            parse_macos_mount("/dev/disk1 on /Volumes/data (apfs, local)").expect("APFS mount");
        assert_eq!(apfs.path, Path::new("/Volumes/data"));
        assert!(!apfs.fskit);
    }

    #[test]
    fn identifies_fskit_chatfs_by_its_event_socket_link() {
        // Keep the socket path within Darwin's Unix address length limit.
        let directory = tempfile::tempdir_in("/tmp").expect("scratch directory");
        let mount = directory.path().join("mounted");
        let other = directory.path().join("other");
        std::fs::create_dir(&mount).expect("mount root");
        std::fs::create_dir(&other).expect("other mount root");
        let uid = rustix::process::geteuid().as_raw();
        let runtime = crate::fs::state::runtime_directory(&mount, uid);
        let private = directory
            .path()
            .join(runtime.file_name().expect("runtime name"));
        std::fs::create_dir(&private).expect("runtime directory");
        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700))
            .expect("private runtime permissions");
        let socket = super::super::control::event_socket_path(&private);
        let _listener = UnixListener::bind(&socket).expect("event listener");
        symlink(&socket, mount.join("events.sock")).expect("mount link");
        symlink(&socket, other.join("events.sock")).expect("other link");

        assert_eq!(event_socket_target(&mount).as_ref(), Some(&socket));
        assert_eq!(event_socket_target(&other), None);

        std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o755))
            .expect("public runtime permissions");
        assert_eq!(event_socket_target(&mount), None);
    }
}
