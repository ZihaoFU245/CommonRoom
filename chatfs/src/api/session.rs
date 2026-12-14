use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{COOKIE, HeaderMap, HeaderValue, ORIGIN, SET_COOKIE};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::client::ApiClient;
use crate::config::Config;
use crate::error::{Error, Result};

const MAX_FILE_BYTES: u64 = 64 * 1024;
const MAX_PASSWORD_BYTES: u64 = 128;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SavedSession {
    server: String,
    cookie: String,
    pub account_id: String,
    pub expires: u64,
    pub keep_logged_in: bool,
}

#[derive(Clone)]
pub struct SessionFile {
    path: PathBuf,
    server: String,
}

#[derive(Deserialize)]
struct Status {
    ok: bool,
    account_id: String,
    keep_logged_in: bool,
}

#[derive(Deserialize)]
struct Renewal {
    ok: bool,
    expires: u64,
}

impl SessionFile {
    pub fn new(config: &Config, override_path: Option<PathBuf>) -> Result<Self> {
        let server = config.api_root.to_string();
        let path = override_path
            .or_else(|| std::env::var_os("COMMONROOM_CREDENTIALS_FILE").map(PathBuf::from))
            .unwrap_or_else(|| {
                crate::config::state_directory()
                    .join("credentials")
                    .join(format!(
                        "{}-{:016x}.json",
                        crate::config::instance_name(&config.server),
                        super::types::fnv1a(server.as_bytes())
                    ))
            });
        if path.file_name().is_none() {
            return Err(Error::invalid("credentials file must name a file"));
        }
        Ok(Self {
            path: std::path::absolute(path)?,
            server,
        })
    }

    fn parent(&self) -> Result<&Path> {
        self.path
            .parent()
            .ok_or_else(|| Error::invalid("credentials file has no parent"))
    }

    async fn lock(&self) -> Result<std::fs::File> {
        let parent = self.parent()?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
        let mut name = std::ffi::OsString::from(".");
        name.push(self.path.file_name().unwrap_or_default());
        name.push(".lock");
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(parent.join(name))?;
        private_file(&file)?;
        loop {
            match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
                Ok(()) => return Ok(file),
                Err(rustix::io::Errno::WOULDBLOCK) => {
                    tokio::time::sleep(Duration::from_millis(100)).await
                }
                Err(error) => return Err(Error::Io(error.into())),
            }
        }
    }

    fn load(&self) -> Result<Option<SavedSession>> {
        let file = match std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&self.path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        private_file(&file)?;
        let mut bytes = Vec::new();
        file.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_FILE_BYTES {
            return Err(Error::invalid("saved session file is too large"));
        }
        let session: SavedSession = serde_json::from_slice(&bytes)
            .map_err(|_| Error::invalid("saved session file is invalid"))?;
        if session.server != self.server {
            return Err(Error::invalid(
                "saved session belongs to another CommonRoom server",
            ));
        }
        if session.account_id.is_empty() || !valid_cookie(&session.cookie) {
            return Err(Error::invalid("saved session file is invalid"));
        }
        Ok(Some(session))
    }

    fn save(&self, session: &SavedSession) -> Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(self.parent()?)?;
        serde_json::to_writer(&mut file, session)?;
        file.write_all(b"\n")?;
        file.as_file().sync_all()?;
        file.persist(&self.path).map_err(|error| error.error)?;
        self.sync_parent()
    }

    fn remove(&self) -> Result<()> {
        std::fs::remove_file(&self.path)?;
        self.sync_parent()
    }

    fn sync_parent(&self) -> Result<()> {
        std::fs::File::open(self.parent()?)?.sync_all()?;
        Ok(())
    }

    pub async fn login(
        &self,
        config: Arc<Config>,
        non_interactive: bool,
        keep: bool,
    ) -> Result<()> {
        let _lock = self.lock().await?;
        if let Some(mut saved) = self.load()? {
            let client = session_client(Arc::clone(&config), Some(&saved.cookie))?;
            match client.session_status().await {
                Ok(status) => {
                    verify_account(&saved, &status)?;
                    if keep && !status.keep_logged_in {
                        client.renew(&mut saved, Some(true)).await?;
                        self.save(&saved)?;
                    }
                    report(&saved.account_id, keep || status.keep_logged_in);
                    return Ok(());
                }
                Err(Error::Authentication) => {}
                Err(error) => return Err(error),
            }
        }

        let (username, password) = login_input(non_interactive).await?;
        let client = session_client(Arc::clone(&config), None)?;
        let cookie = client.sign_in(&username, &password).await?;
        let client = session_client(config, Some(&cookie))?;
        let result = async {
            let status = client.session_status().await?;
            let mut session = SavedSession {
                server: self.server.clone(),
                cookie,
                account_id: status.account_id,
                expires: 0,
                keep_logged_in: status.keep_logged_in,
            };
            client.renew(&mut session, keep.then_some(true)).await?;
            self.save(&session)?;
            report(&session.account_id, session.keep_logged_in);
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = client.revoke().await;
        }
        result
    }

    pub async fn status(&self, config: Arc<Config>) -> Result<()> {
        let saved = self.load()?.ok_or(Error::Authentication)?;
        let status = session_client(config, Some(&saved.cookie))?
            .session_status()
            .await?;
        verify_account(&saved, &status)?;
        report(&status.account_id, status.keep_logged_in);
        Ok(())
    }

    pub async fn logout(&self, config: Arc<Config>) -> Result<()> {
        let _lock = self.lock().await?;
        if let Some(saved) = self.load()? {
            let client = session_client(config, Some(&saved.cookie))?;
            match client.revoke().await {
                Ok(()) | Err(Error::Authentication) => self.remove()?,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub(crate) async fn connect(self, config: Arc<Config>) -> Result<ApiClient> {
        let mut saved = self.load()?.ok_or(Error::Authentication)?;
        let mut client = session_client(config, Some(&saved.cookie))?;
        self.refresh(&client, &mut saved).await?;
        client.bind_browser(self, saved);
        Ok(client)
    }

    pub(crate) async fn refresh(&self, client: &ApiClient, saved: &mut SavedSession) -> Result<()> {
        let _lock = self.lock().await?;
        let status = client.session_status().await?;
        verify_account(saved, &status)?;
        client.renew(saved, None).await?;
        saved.keep_logged_in = status.keep_logged_in;
        if let Some(browser) = &client.browser {
            browser.expires.send_replace(saved.expires);
        }
        if self.load()?.is_some_and(|current| {
            current.cookie == saved.cookie
                && (current.expires != saved.expires
                    || current.keep_logged_in != saved.keep_logged_in)
        }) {
            self.save(saved)?;
        }
        Ok(())
    }
}

fn private_file(file: &std::fs::File) -> Result<()> {
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != rustix::process::geteuid().as_raw()
        || metadata.mode() & 0o077 != 0
    {
        return Err(Error::permission(
            "credentials file and lock must be private regular files owned by this user",
        ));
    }
    Ok(())
}

fn valid_cookie(cookie: &str) -> bool {
    cookie.split_once('=').is_some_and(|(name, token)| {
        matches!(name, "chat_session" | "__Host-chat_session")
            && !token.is_empty()
            && token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

fn session_client(config: Arc<Config>, cookie: Option<&str>) -> Result<ApiClient> {
    let mut headers = HeaderMap::new();
    let origin = HeaderValue::from_str(&config.server.origin().ascii_serialization())
        .map_err(|_| Error::invalid("invalid CommonRoom Origin"))?;
    headers.insert(ORIGIN, origin);
    headers.insert("X-Chat-Name-Colors", HeaderValue::from_static("1"));
    if let Some(cookie) = cookie {
        let mut value =
            HeaderValue::from_str(cookie).map_err(|_| Error::invalid("invalid session cookie"))?;
        value.set_sensitive(true);
        headers.insert(COOKIE, value);
    }
    ApiClient::new(config, headers)
}

impl ApiClient {
    async fn sign_in(&self, username: &str, password: &str) -> Result<String> {
        let response = self
            .request(
                self.endpoint(reqwest::Method::POST, "api/login")
                    .json(&json!({"username": username, "password": password})),
            )
            .await?;
        response
            .headers()
            .get_all(SET_COOKIE)
            .iter()
            .filter_map(|header| header.to_str().ok()?.split(';').next())
            .find(|cookie| valid_cookie(cookie))
            .map(str::to_owned)
            .ok_or_else(|| Error::invalid("CommonRoom did not return a session cookie"))
    }

    async fn session_status(&self) -> Result<Status> {
        let status: Status = self
            .json(self.endpoint(reqwest::Method::GET, "api/session"))
            .await?;
        if !status.ok || status.account_id.is_empty() {
            return Err(Error::invalid("invalid CommonRoom session status"));
        }
        Ok(status)
    }

    async fn renew(&self, saved: &mut SavedSession, keep: Option<bool>) -> Result<()> {
        let mut body = json!({"account_id": saved.account_id});
        if let Some(keep) = keep {
            body["keep_logged_in"] = json!(keep);
        }
        let renewal: Renewal = self
            .json(
                self.endpoint(reqwest::Method::POST, "api/session")
                    .json(&body),
            )
            .await?;
        if !renewal.ok || renewal.expires == 0 {
            return Err(Error::invalid("invalid CommonRoom session expiry"));
        }
        saved.expires = renewal.expires;
        if let Some(keep) = keep {
            saved.keep_logged_in = keep;
        }
        Ok(())
    }

    async fn revoke(&self) -> Result<()> {
        let response: serde_json::Value = self
            .json(
                self.endpoint(reqwest::Method::POST, "api/logout")
                    .json(&json!({})),
            )
            .await?;
        if response["ok"] != true {
            return Err(Error::invalid("CommonRoom did not confirm logout"));
        }
        Ok(())
    }
}

fn verify_account(saved: &SavedSession, status: &Status) -> Result<()> {
    if saved.account_id != status.account_id {
        return Err(Error::Authentication);
    }
    Ok(())
}

fn report(account: &str, remember: bool) {
    println!(
        "account\t{account}\nkeep-logged-in\t{}",
        if remember { "yes" } else { "no" }
    );
}

async fn login_input(non_interactive: bool) -> Result<(String, String)> {
    let env = |name| match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(_) => Err(Error::invalid(format!("{name} must be UTF-8"))),
    };
    let username = env("COMMONROOM_USERNAME")?;
    let password = env("COMMONROOM_PASSWORD")?;
    let path = std::env::var_os("COMMONROOM_PASSWORD_FILE");
    let username = match username {
        Some(username) => username,
        None if non_interactive => return Err(Error::invalid("set COMMONROOM_USERNAME")),
        None => prompt("CommonRoom username: ", false).await?,
    };
    let password = match (password, path) {
        (Some(_), Some(_)) => {
            return Err(Error::invalid(
                "set only one of COMMONROOM_PASSWORD and COMMONROOM_PASSWORD_FILE",
            ));
        }
        (Some(password), None) => password,
        (None, Some(path)) => {
            let mut bytes = Vec::new();
            std::fs::File::open(path)?
                .take(MAX_PASSWORD_BYTES + 3)
                .read_to_end(&mut bytes)?;
            let mut password = String::from_utf8(bytes)
                .map_err(|_| Error::invalid("password file must be UTF-8"))?;
            trim_line_end(&mut password);
            password
        }
        (None, None) if non_interactive => {
            return Err(Error::invalid(
                "set COMMONROOM_PASSWORD or COMMONROOM_PASSWORD_FILE",
            ));
        }
        (None, None) => prompt("CommonRoom password: ", true).await?,
    };
    if username.is_empty() || password.is_empty() || password.len() as u64 > MAX_PASSWORD_BYTES {
        return Err(Error::invalid(
            "enter a username and a password of 1–128 bytes",
        ));
    }
    Ok((username, password))
}

async fn prompt(label: &str, secret: bool) -> Result<String> {
    use nix::sys::termios::{LocalFlags, SetArg, tcgetattr, tcsetattr};
    use tokio::signal::unix::{SignalKind, signal};

    let mut tty = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open("/dev/tty")
        .map_err(|_| {
            Error::invalid(
                "interactive login needs a terminal; set the credential environment variables",
            )
        })?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    let mut hangup = signal(SignalKind::hangup())?;
    let mut echo = if secret {
        let original = tcgetattr(&tty).map_err(std::io::Error::from)?;
        let mut hidden = original.clone();
        hidden
            .local_flags
            .remove(LocalFlags::ECHO | LocalFlags::ECHONL);
        let guard = EchoGuard {
            tty: tty.try_clone()?,
            original,
        };
        tcsetattr(&tty, SetArg::TCSANOW, &hidden).map_err(std::io::Error::from)?;
        Some(guard)
    } else {
        None
    };
    tty.write_all(label.as_bytes())?;
    let result = tokio::select! {
        line = read_terminal_line(&tty) => line,
        _ = interrupt.recv() => Err(Error::invalid("login cancelled")),
        _ = terminate.recv() => Err(Error::invalid("login cancelled")),
        _ = hangup.recv() => Err(Error::invalid("terminal closed")),
    };
    if let Some(guard) = echo.take() {
        drop(guard);
        tty.write_all(b"\n")?;
    }
    let mut line = result?;
    trim_line_end(&mut line);
    Ok(line)
}

struct EchoGuard {
    tty: std::fs::File,
    original: nix::sys::termios::Termios,
}

impl Drop for EchoGuard {
    fn drop(&mut self) {
        use nix::sys::termios::{SetArg, tcsetattr};
        let _ = tcsetattr(&self.tty, SetArg::TCSANOW, &self.original);
    }
}

async fn read_terminal_line(mut tty: &std::fs::File) -> Result<String> {
    let mut buffer = [0; 4096];
    loop {
        match tty.read(&mut buffer) {
            Ok(0) => return Err(Error::invalid("terminal closed")),
            Ok(length) => {
                return String::from_utf8(buffer[..length].to_vec())
                    .map_err(|_| Error::invalid("terminal input must be UTF-8"));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                // Yield so Ctrl-C and termination can restore the terminal mode.
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn trim_line_end(value: &mut String) {
    if value.ends_with('\n') {
        value.pop();
        if value.ends_with('\r') {
            value.pop();
        }
    }
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn saved_session_is_private_and_bound_to_its_deployment() {
        let temp = tempfile::tempdir().expect("temporary credentials directory");
        let path = temp.path().join("session.json");
        let config = Config::for_server(Some("https://chat.example/chat")).expect("deployment");
        let file = SessionFile::new(&config, Some(path.clone())).expect("session file");
        let mut saved = SavedSession {
            server: config.api_root.to_string(),
            account_id: "account".to_owned(),
            cookie: "chat_session=abcdef".to_owned(),
            expires: 10,
            keep_logged_in: true,
        };
        file.save(&saved).expect("save");
        assert_eq!(path.metadata().expect("metadata").mode() & 0o777, 0o600);
        saved.expires = 20;
        file.save(&saved).expect("replace");
        assert_eq!(file.load().expect("read").expect("session").expires, 20);

        let other = Config::for_server(Some("https://chat.example/other")).expect("deployment");
        let other = SessionFile::new(&other, Some(path.clone())).expect("session file");
        assert!(other.load().is_err());

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644))
            .expect("change mode");
        assert!(matches!(file.load(), Err(Error::Forbidden(_))));
    }
}
