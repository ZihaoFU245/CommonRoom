use serde::{Deserialize, Serialize};
mod strict_json;

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub bind: String,
    pub origins: Vec<String>,
    pub production: bool,
    pub direct_bot_http: bool,
    pub trust: std::net::IpAddr,
    pub set_real_ip_from: Option<String>,
    pub base_url: String,
    pub max_users: usize,
    pub max_rooms: usize,
    pub max_messages: usize,
    pub database: DatabaseConfig,
    pub server: ServerConfig,
    pub media: MediaConfig,
    pub avatar_hosts: Vec<String>,
    pub s3: Option<S3Config>,
}

/// Restart-required resource budgets. These apply to both database backends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ServerConfig {
    pub max_http_connections: u32,
    pub http_per_account: u32,
    pub io_jobs: u32,
    pub password_jobs: u32,
    pub browser_sockets: u32,
    pub bot_sockets: u32,
    pub sockets_per_account: u32,
    pub header_timeout_seconds: u64,
    pub body_timeout_seconds: u64,
    pub write_timeout_seconds: u64,
    pub request_timeout_seconds: u64,
    pub ordering_timeout_seconds: u64,
    pub offline_session_lease: String,
    pub cache: CacheConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_metrics_sample_percent: Option<u8>,
}
impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            max_http_connections: 512,
            http_per_account: 8,
            io_jobs: 64,
            password_jobs: 2,
            browser_sockets: 128,
            bot_sockets: 64,
            sockets_per_account: 4,
            header_timeout_seconds: 15,
            body_timeout_seconds: 15,
            write_timeout_seconds: 30,
            request_timeout_seconds: 120,
            ordering_timeout_seconds: 5,
            offline_session_lease: "12h".into(),
            cache: CacheConfig::default(),
            client_metrics_sample_percent: None,
        }
    }
}
impl ServerConfig {
    pub(crate) fn offline_session_lease_seconds(&self) -> Result<u64, String> {
        let duration = &self.offline_session_lease;
        let seconds =
            [("m", 60), ("h", 3600), ("d", 86400)]
                .into_iter()
                .find_map(|(unit, scale)| {
                    let amount = duration.strip_suffix(unit)?;
                    if amount.is_empty() || !amount.bytes().all(|byte| byte.is_ascii_digit()) {
                        return None;
                    }
                    amount.parse::<u64>().ok()?.checked_mul(scale)
                });
        seconds.filter(|seconds| *seconds > 0).ok_or_else(|| {
            "server.offline_session_lease must be a positive duration such as 30m, 12h or 7d."
                .into()
        })
    }

    fn validate(&self) -> Result<(), String> {
        self.cache.validate()?;
        self.offline_session_lease_seconds()?;
        if self
            .client_metrics_sample_percent
            .is_some_and(|percent| percent > 100)
        {
            return Err("server.client_metrics_sample_percent must be between 0 and 100.".into());
        }
        for (name, value, maximum) in [
            ("max_http_connections", self.max_http_connections, 16384),
            ("http_per_account", self.http_per_account, 256),
            ("io_jobs", self.io_jobs, 4096),
            ("password_jobs", self.password_jobs, 32),
            ("browser_sockets", self.browser_sockets, 4096),
            ("bot_sockets", self.bot_sockets, 4096),
            ("sockets_per_account", self.sockets_per_account, 64),
        ] {
            if !(1..=maximum).contains(&value) {
                return Err(format!("server.{name} must be between 1 and {maximum}."));
            }
        }
        for (name, value, maximum) in [
            ("header_timeout_seconds", self.header_timeout_seconds, 120),
            ("body_timeout_seconds", self.body_timeout_seconds, 120),
            ("write_timeout_seconds", self.write_timeout_seconds, 300),
            (
                "ordering_timeout_seconds",
                self.ordering_timeout_seconds,
                120,
            ),
        ] {
            if !(1..=maximum).contains(&value) {
                return Err(format!("server.{name} must be between 1 and {maximum}."));
            }
        }
        if !(110..=300).contains(&self.request_timeout_seconds) {
            return Err("server.request_timeout_seconds must be between 110 and 300 (media completion needs 100 seconds).".into());
        }
        Ok(())
    }
}
/// Backend selection is persisted; connection URLs and credentials are not.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct DatabaseConfig {
    pub backend: DatabaseBackend,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub postgres_pool: Option<PostgresPoolConfig>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct HistoryCacheConfig {
    #[serde(with = "byte_size")]
    pub max_bytes: u64,
    pub max_messages: usize,
    pub max_pages: usize,
    pub per_conversation: usize,
}
impl Default for HistoryCacheConfig {
    fn default() -> Self {
        Self {
            max_bytes: 32 * 1024 * 1024,
            max_messages: 10_000,
            max_pages: 256,
            per_conversation: 1000,
        }
    }
}

/// Application cache budgets, independent of the database backend. Restart required.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct CacheConfig {
    pub history: HistoryCacheConfig,
    pub unread_entries: usize,
    pub snapshots: SnapshotCacheConfig,
}
impl Default for CacheConfig {
    fn default() -> Self {
        Self {
            history: HistoryCacheConfig::default(),
            unread_entries: 4096,
            snapshots: SnapshotCacheConfig::default(),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SnapshotCacheConfig {
    #[serde(with = "byte_size")]
    pub max_bytes: u64,
    pub max_entries: usize,
}
impl Default for SnapshotCacheConfig {
    fn default() -> Self {
        Self {
            max_bytes: 32 * 1024 * 1024,
            max_entries: 128,
        }
    }
}
impl CacheConfig {
    fn validate(&self) -> Result<(), String> {
        let history = &self.history;
        if !(4096..=1024 * 1024 * 1024).contains(&history.max_bytes)
            || !(4..=100_000).contains(&history.max_messages)
            || !(4..=4096).contains(&history.max_pages)
            || !(1..=100_000).contains(&history.per_conversation)
            || !(4..=100_000).contains(&self.unread_entries)
            || !(4096..=1024 * 1024 * 1024).contains(&self.snapshots.max_bytes)
            || !(1..=4096).contains(&self.snapshots.max_entries)
        {
            return Err("server.cache requires history max_bytes 4k..1g, max_messages 4..100000, max_pages 4..4096, per_conversation 1..100000; unread_entries 4..100000; snapshots max_bytes 4k..1g and max_entries 1..4096.".into());
        }
        Ok(())
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PostgresPoolConfig {
    pub min_readers: u32,
    pub max_readers: u32,
    pub max_writers: u32,
    pub idle_timeout_seconds: u64,
}
impl Default for PostgresPoolConfig {
    fn default() -> Self {
        Self {
            min_readers: 2,
            max_readers: 8,
            max_writers: 8,
            idle_timeout_seconds: 600,
        }
    }
}
impl DatabaseConfig {
    fn validate(&self) -> Result<(), String> {
        let pool = self.postgres_pool.clone().unwrap_or_default();
        if pool.max_readers == 0
            || pool.max_readers > 64
            || pool.min_readers > pool.max_readers
            || pool.max_writers == 0
            || pool.max_writers > 32
            || !(1..=86_400).contains(&pool.idle_timeout_seconds)
        {
            return Err("database.postgres_pool requires 0 <= min_readers <= max_readers <= 64, positive max_readers, 1 <= max_writers <= 32 and 1 <= idle_timeout_seconds <= 86400.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DatabaseBackend {
    #[default]
    Sqlite,
    Postgres,
}
/// Provider-neutral connection settings. Credentials are environment-only.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct S3Config {
    pub endpoint: String,
    pub public_endpoint: Option<String>,
    pub bucket: String,
    pub region: String,
    pub path_style: bool,
}
impl Default for S3Config {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            public_endpoint: None,
            bucket: String::new(),
            region: "us-east-1".into(),
            path_style: true,
        }
    }
}
/// Byte counts accept binary k/m/g units and retain exact integer precision.
pub(crate) fn parse_byte_size(value: &str) -> Result<u64, String> {
    let (digits, scale) = match value.as_bytes().last().map(u8::to_ascii_lowercase) {
        Some(b'k') => (&value[..value.len() - 1], 1024u64),
        Some(b'm') => (&value[..value.len() - 1], 1024u64.pow(2)),
        Some(b'g') => (&value[..value.len() - 1], 1024u64.pow(3)),
        _ => (value, 1),
    };
    if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
        return Err("Use a positive byte count or integer k/m/g units, e.g. 512k, 25m, 1g.".into());
    }
    digits
        .parse::<u64>()
        .ok()
        .and_then(|n| n.checked_mul(scale))
        .filter(|n| *n > 0)
        .ok_or_else(|| "Byte size is zero or too large.".into())
}
pub(crate) fn format_byte_size(value: u64) -> String {
    for (suffix, scale) in [("g", 1024u64.pow(3)), ("m", 1024u64.pow(2)), ("k", 1024)] {
        if value > 0 && value.is_multiple_of(scale) {
            return format!("{}{suffix}", value / scale);
        }
    }
    value.to_string()
}
mod byte_size {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};
    pub fn serialize<S: Serializer>(value: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&super::format_byte_size(*value))
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Size {
            Text(String),
            Bytes(u64),
        }
        match Size::deserialize(deserializer)? {
            Size::Text(value) => super::parse_byte_size(&value).map_err(D::Error::custom),
            Size::Bytes(value) => Ok(value),
        }
    }
}
/// Admission and retention policy, independent of the S3 provider.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct MediaConfig {
    pub authorization_lease_seconds: u64,
    #[serde(with = "byte_size")]
    pub max_size: u64,
    pub max_age: i64,
    pub pending_ttl: u64,
    pub cleanup_interval: u64,
    pub cleanup_batch: usize,
    #[serde(with = "byte_size")]
    pub user_quota: u64,
    pub pending_limit: u64,
    pub allocations_per_minute: u64,
    pub library_limit: u64,
    pub library_owned_limit: u64,
    pub library_recent_limit: u64,
    #[serde(with = "byte_size")]
    pub library_cleanup_bytes: u64,
    pub library_cleanup_objects: u64,
}
impl Default for MediaConfig {
    fn default() -> Self {
        Self {
            authorization_lease_seconds: 900,
            max_size: 25 * 1024 * 1024,
            max_age: 7 * 86400,
            pending_ttl: 86400,
            cleanup_interval: 86400,
            cleanup_batch: 32,
            user_quota: 1024 * 1024 * 1024,
            pending_limit: 8,
            allocations_per_minute: 30,
            library_limit: 1000,
            library_owned_limit: 1000,
            library_recent_limit: 50,
            library_cleanup_bytes: 1024 * 1024 * 1024,
            library_cleanup_objects: 10000,
        }
    }
}
impl MediaConfig {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if !(1..=86400).contains(&self.authorization_lease_seconds) {
            let message = "media.authorization_lease_seconds must be 1..86400.";
            return Err(message.into());
        }
        if !(1..=10000).contains(&self.library_limit)
            || !(1..=10000).contains(&self.library_owned_limit)
            || !(1..=100).contains(&self.library_recent_limit)
            || !(1..=1_000_000_000_000_000).contains(&self.library_cleanup_bytes)
            || !(1..=1_000_000).contains(&self.library_cleanup_objects)
        {
            return Err("Invalid media library configuration: library_limit/library_owned_limit 1..10000, library_recent_limit 1..100, library_cleanup_bytes 1..1000000000000000, library_cleanup_objects 1..1000000 required.".into());
        }
        if self.max_size == 0
            || self.max_size > 5_000_000_000
            || (self.max_age != -1 && !(1..=315360000).contains(&self.max_age))
            || !(3600..=604800).contains(&self.pending_ttl)
            || !(1..=86400).contains(&self.cleanup_interval)
            || !(1..=1024).contains(&self.cleanup_batch)
            || self.user_quota < self.max_size
            || self.user_quota > 1_000_000_000_000_000
            || !(1..=1024).contains(&self.pending_limit)
            || !(1..=10000).contains(&self.allocations_per_minute)
        {
            return Err("Invalid media configuration: max_size 1..5000000000 bytes, positive bounded quotas, max_age -1 or 1..315360000 seconds, pending_ttl 3600..604800, cleanup_interval 1..86400, cleanup_batch/pending_limit 1..1024, allocations_per_minute 1..10000 required.".into());
        }
        Ok(())
    }
}
impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:3000".into(),
            production: false,
            direct_bot_http: false,
            trust: std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            set_real_ip_from: Some("X-Forwarded-For".into()),
            base_url: "/".into(),
            max_users: 64,
            max_rooms: 64,
            max_messages: 1000,
            database: DatabaseConfig::default(),
            server: ServerConfig::default(),
            media: MediaConfig::default(),
            avatar_hosts: Vec::new(),
            s3: None,
            origins: vec![
                "http://localhost:5173".into(),
                "http://127.0.0.1:5173".into(),
                "http://localhost:3000".into(),
                "http://127.0.0.1:3000".into(),
            ],
        }
    }
}
impl Config {
    fn parse(bytes: &[u8]) -> Result<Self, String> {
        let strict_json::UniqueValue(value) =
            serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
        serde_json::from_value(value).map_err(|e| e.to_string())
    }

    /// Wildcard browser access still requires a concrete, supported web origin.
    pub(crate) fn allows_origin(&self, origin: &str) -> bool {
        valid_origin(origin, self.production)
            && self
                .origins
                .iter()
                .any(|allowed| allowed == "*" || allowed == origin)
    }
    #[cfg(test)]
    pub(crate) fn read_database(data: &std::path::Path) -> Result<DatabaseConfig, String> {
        Self::read_database_file(&data.join("config.json"))
    }

    pub(crate) fn read_database_file(
        config_path: &std::path::Path,
    ) -> Result<DatabaseConfig, String> {
        let (_, config) = Self::read_saved(config_path)?;
        config.database.validate()?;
        config.server.validate()?;
        Ok(config.database)
    }

    pub(crate) fn read_existing_file(
        config_path: &std::path::Path,
    ) -> Result<(Vec<u8>, Self), String> {
        let (raw, config) = Self::read_saved(config_path)?;
        let Some(bytes) = raw else {
            return Err(format!(
                "Configuration file {} does not exist.",
                config_path.display()
            ));
        };
        config.validate()?;
        Ok((bytes, config))
    }

    fn read_saved(config_path: &std::path::Path) -> Result<(Option<Vec<u8>>, Self), String> {
        let raw = read_config_file(config_path)?;
        let config = raw
            .as_deref()
            .map(Self::parse)
            .transpose()
            .map_err(|error| format!("Invalid {}: {error}", config_path.display()))?
            .unwrap_or_default();
        Ok((raw, config))
    }

    #[cfg(test)]
    pub(crate) fn prepare_startup(
        data: &std::path::Path,
        overrides: StartupOverrides,
    ) -> Result<PreparedConfig, String> {
        Self::prepare_startup_file(&data.join("config.json"), overrides)
    }

    pub(crate) fn prepare_startup_file(
        config_path: &std::path::Path,
        overrides: StartupOverrides,
    ) -> Result<PreparedConfig, String> {
        let (raw, mut config) = Self::read_saved(config_path)?;
        config.apply_overrides(overrides)?;
        config.validate()?;
        Ok(PreparedConfig {
            path: config_path.to_path_buf(),
            raw,
            config,
        })
    }

    pub(crate) fn client_metrics_sample_percent(&self) -> u8 {
        self.server
            .client_metrics_sample_percent
            .unwrap_or(if self.production { 5 } else { 100 })
    }

    pub fn display(&self) -> Result<String, String> {
        let mut display = self.clone();
        display.server.client_metrics_sample_percent = Some(self.client_metrics_sample_percent());
        serde_json::to_string_pretty(&display)
            .map_err(|_| "Could not display configuration.".into())
    }
    #[cfg(test)]
    pub fn load(data: &std::path::Path) -> Result<Self, String> {
        Self::prepare_startup_file(&data.join("config.json"), Default::default())?.persist()
    }

    fn apply_overrides(&mut self, overrides: StartupOverrides) -> Result<(), String> {
        let saved_production = self.production;
        self.production = !cfg!(debug_assertions)
            || overrides.production
            || std::env::var("CHAT_PRODUCTION").as_deref() == Ok("1")
            || saved_production;
        if let Some(origin) = overrides
            .origin
            .or_else(|| std::env::var("CHAT_ORIGIN").ok())
        {
            self.origins = vec![origin];
        } else if self.production && !saved_production {
            return Err(
                "First production start requires --origin or CHAT_ORIGIN=https://your-host".into(),
            );
        }
        match overrides
            .direct_bot_http
            .map_or_else(|| std::env::var("CHAT_DIRECT_BOT_HTTP"), Ok)
        {
            Ok(value) if value == "1" => self.direct_bot_http = true,
            Ok(value) if value == "0" => self.direct_bot_http = false,
            Ok(_) => {
                return Err(
                    "Direct bot HTTP must be 0 or 1 (--direct-bot-http or CHAT_DIRECT_BOT_HTTP)."
                        .into(),
                );
            }
            Err(std::env::VarError::NotPresent) => {}
            Err(_) => return Err("Invalid CHAT_DIRECT_BOT_HTTP.".into()),
        }
        let base_url = overrides
            .base_url
            .or_else(|| std::env::var("CHAT_BASE_URL").ok());
        self.base_url = normalize_base_url(base_url.as_deref().unwrap_or(&self.base_url))?;
        if let Some(value) = overrides.trust.or_else(|| std::env::var("CHAT_TRUST").ok()) {
            self.trust = value.parse().map_err(
                |_| "Trusted proxy must be a single IP address (--trust or CHAT_TRUST).",
            )?;
        }
        if let Some(value) = overrides.bind.or_else(|| std::env::var("CHAT_BIND").ok()) {
            self.bind = value;
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), String> {
        if let Some(name) = &self.set_real_ip_from {
            axum::http::HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| "set_real_ip_from must be a valid HTTP header name or null.")?;
        }
        self.media.validate()?;
        if self.origins.is_empty()
            || self.origins.len() > 32
            || self
                .origins
                .iter()
                .any(|origin| origin != "*" && !valid_origin(origin, self.production))
        {
            return Err("origins must contain 1 to 32 exact HTTP(S) origins without paths or trailing slashes, or '*'; production requires HTTPS.".into());
        }
        if self.direct_bot_http && !private_peer(self.trust) {
            return Err("direct_bot_http requires a loopback or private trusted peer.".into());
        }
        if self.avatar_hosts.len() > 32
            || self
                .avatar_hosts
                .iter()
                .any(|host| !valid_avatar_host(host))
        {
            return Err("avatar_hosts must contain at most 32 exact canonical hostnames without schemes, ports, paths or wildcards.".into());
        }
        self.database.validate()?;
        self.server.validate()?;
        validate_limits(self.max_users, self.max_rooms, self.max_messages)?;
        self.bind
            .parse::<std::net::SocketAddr>()
            .map_err(|_| "bind must be an IP address and port, such as 127.0.0.1:3000.")?;
        Ok(())
    }
}
fn valid_origin(origin: &str, production: bool) -> bool {
    let Ok(uri) = origin.parse::<axum::http::Uri>() else {
        return false;
    };
    matches!(uri.scheme_str(), Some("https") | Some("http"))
        && (!production || uri.scheme_str() == Some("https"))
        && uri.authority().is_some_and(|a| !a.as_str().contains('@'))
        && uri.path_and_query().is_none_or(|p| p.as_str() == "/")
        && !origin.ends_with('/')
}
#[derive(Default)]
pub(crate) struct StartupOverrides {
    pub(crate) bind: Option<String>,
    pub(crate) origin: Option<String>,
    pub(crate) base_url: Option<String>,
    pub(crate) trust: Option<String>,
    pub(crate) direct_bot_http: Option<String>,
    pub(crate) production: bool,
}

pub(crate) struct PreparedConfig {
    path: std::path::PathBuf,
    raw: Option<Vec<u8>>,
    pub(crate) config: Config,
}

impl PreparedConfig {
    pub(crate) fn ensure_unchanged(&self) -> Result<(), String> {
        if read_config_file(&self.path)? != self.raw {
            return Err(
                "Configuration changed during startup; restart to use the new settings.".into(),
            );
        }
        Ok(())
    }

    pub(crate) fn persist(self) -> Result<Config, String> {
        self.ensure_unchanged()?;
        let normalized = serde_json::to_value(&self.config).map_err(|error| error.to_string())?;
        let unchanged = self.raw.as_deref().is_some_and(|bytes| {
            serde_json::from_slice::<serde_json::Value>(bytes)
                .ok()
                .as_ref()
                == Some(&normalized)
        });
        if !unchanged {
            let mut bytes =
                serde_json::to_vec_pretty(&self.config).map_err(|error| error.to_string())?;
            bytes.push(b'\n');
            persist_config(&self.path, &bytes)?;
        }
        Ok(self.config)
    }
}

fn read_config_file(path: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
    if path.is_dir() {
        return Err(format!(
            "Configuration path {} is a directory.",
            path.display()
        ));
    }
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

fn persist_config(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = match path.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir,
        _ => std::path::Path::new("."),
    };
    std::fs::create_dir_all(parent).map_err(|e| format!("Could not save configuration: {e}"))?;
    // A unique, exclusive sibling avoids following a stale temporary symlink.
    let temp = parent.join(format!("config.{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temp, path)?;
        #[cfg(unix)]
        std::fs::File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result.map_err(|e| format!("Could not save configuration: {e}"))
}

fn normalize_base_url(value: &str) -> Result<String, String> {
    if value == "/" {
        return Ok(value.into());
    }
    if !value.starts_with('/')
        || value.trim_end_matches('/').split('/').skip(1).any(|part| {
            part.is_empty()
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        || value.ends_with("//")
    {
        return Err(
            "base_url must be a path such as / or /commonroom/ (letters, digits, - and _).".into(),
        );
    }
    Ok(format!("{}/", value.trim_end_matches('/')))
}

fn private_peer(ip: std::net::IpAddr) -> bool {
    match ip.to_canonical() {
        std::net::IpAddr::V4(ip) => ip.is_loopback() || ip.is_private(),
        std::net::IpAddr::V6(ip) => ip.is_loopback() || ip.is_unique_local(),
    }
}

pub(crate) fn valid_avatar_host(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && !value.contains('*')
        && url::Host::parse(value).is_ok_and(|host| host.to_string() == value)
}

pub(crate) fn validate_limits(users: usize, rooms: usize, messages: usize) -> Result<(), String> {
    if users == 0 || rooms == 0 || messages == 0 {
        return Err("max_users, max_rooms and max_messages must be positive integers.".into());
    }
    if users > 256 || rooms > 1024 || messages > 1_000_000 {
        return Err("Limits exceed supported ceilings: max_users 256, max_rooms 1024, max_messages 1000000.".into());
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)] // Test fixtures intentionally assert success.
mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used)] // Test assertions.
mod media_config_tests;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod byte_size_tests;
