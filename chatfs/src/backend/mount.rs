//! FUSE session lifecycle.
//!
//! The FUSE dispatch loop runs on a dedicated OS thread. `Session::new` is
//! called first, off the async runtime, so mounting errors (including a missing
//! `/dev/fuse`) are reported before the daemon claims to be running. The async
//! side then waits for either the session to end on its own (for example after
//! `fusermount3 -u`) or a termination signal.

use std::path::{Path, PathBuf};
use std::time::Duration;

use fuser::{Config as FuseConfig, MountOption, Session, SessionACL};

use crate::error::{Error, Result};
use crate::fs::ChatFs;

const UNMOUNT_JOIN_TIMEOUT: Duration = Duration::from_secs(5);

fn options(fs: &ChatFs) -> FuseConfig {
    let config = fs.config();
    let mut options = vec![
        MountOption::FSName(format!("chatfs:{}", config.instance)),
        MountOption::Subtype("chatfs".to_owned()),
        MountOption::DefaultPermissions,
    ];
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
    fuse.n_threads = Some(4);
    fuse
}

pub(super) fn check_mountpoint(path: &Path, allow_stale: bool) -> Result<PathBuf> {
    let path = std::path::absolute(path)?;
    let mountpoint = path.canonicalize().unwrap_or(path);
    if !check_existing_mount(&mountpoint, allow_stale)? {
        prepare(&mountpoint)?;
        return Ok(mountpoint.canonicalize()?);
    }
    Ok(mountpoint)
}

fn check_existing_mount(mountpoint: &Path, allow_stale: bool) -> Result<bool> {
    let Some(fstype) = fuse_mount_type(mountpoint) else {
        return Ok(false);
    };
    let disconnected = std::fs::metadata(mountpoint)
        .is_err_and(|error| error.raw_os_error() == Some(libc::ENOTCONN));
    if fstype == "fuse.chatfs" && allow_stale && disconnected {
        return Ok(true);
    }
    Err(Error::conflict(format!(
        "mountpoint `{}` already has a FUSE mount",
        mountpoint.display()
    )))
}

pub async fn run(fs: ChatFs) -> Result<()> {
    let mountpoint = fs.mountpoint().to_path_buf();
    if check_existing_mount(&mountpoint, fs.config().allow_stale)? {
        tracing::warn!(path = %mountpoint.display(), "detaching a disconnected ChatFS mount");
        unmount(&mountpoint);
        if fuse_mount_type(&mountpoint).is_some() {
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
                    " (is /dev/fuse present and accessible?)"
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

    let recovery =
        (!fs.config().read_only).then(|| tokio::spawn(super::actions::recover_pending(fs.clone())));
    let finished = tokio::select! {
        result = &mut finished_rx => Ok(result),
        signal = shutdown_signal() => {
            tracing::info!(signal, "unmounting chatfs");
            if let Err(error) = unmounter.unmount() {
                tracing::warn!(%error, "session unmount failed; trying the host helper");
                unmount(&mountpoint);
            }
            tokio::time::timeout(UNMOUNT_JOIN_TIMEOUT, &mut finished_rx)
                .await
                .map_err(|_| Error::Mount(format!("mountpoint `{}` is still busy after unmount", mountpoint.display())))
        }
    };
    if let Some(recovery) = recovery {
        recovery.abort();
    }
    let finished = finished?;
    thread
        .join()
        .map_err(|_| Error::Mount("FUSE thread panicked".to_owned()))?;
    finished
        .map_err(|_| Error::Mount("FUSE thread stopped unexpectedly".to_owned()))?
        .map_err(|error| Error::Mount(format!("FUSE session failed: {error}")))
}

fn fuse_mount_type(mountpoint: &Path) -> Option<String> {
    let mountinfo = std::fs::read_to_string("/proc/self/mountinfo").ok()?;
    mountinfo
        .lines()
        .filter_map(|line| {
            let (left, right) = line.split_once(" - ")?;
            let path = left.split_whitespace().nth(4)?;
            let fstype = right.split_whitespace().next()?;
            (Path::new(&super::decode_mountinfo(path)) == mountpoint && fstype.starts_with("fuse"))
                .then(|| fstype.to_owned())
        })
        .next_back()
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
