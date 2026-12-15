use std::path::PathBuf;

use url::Url;

use crate::api::types::sanitize_component;
use crate::error::Error;

pub const DEFAULT_SERVER: &str = "http://127.0.0.1:3000";
pub const SERVER_ENV: &str = "COMMONROOM_SERVER";

#[derive(Debug, Clone)]
pub struct Config {
    pub server: Url,
    pub api_root: Url,
    pub ws_url: Url,
    pub mountpoint: PathBuf,
    pub instance: String,
    pub read_only: bool,
    pub allow_other: bool,
    pub allow_root: bool,
    pub cache_capacity: usize,
    pub download_cache: PathBuf,
    pub metadata_ttl: std::time::Duration,
    pub allow_stale: bool,
    pub library: bool,
    pub foreground: bool,
}

#[derive(Debug, Clone, Default)]
pub struct MountOptions {
    pub read_only: bool,
    pub allow_other: bool,
    pub allow_root: bool,
    pub instance: Option<String>,
    pub cache_capacity: Option<usize>,
    pub allow_stale: bool,
    pub library: bool,
    pub foreground: bool,
}

impl Config {
    pub fn from_mount_spec(spec: &str, server: Option<&str>) -> Result<Self, Error> {
        let parsed = parse_mount_spec(spec, server)?;
        Self::assemble(parsed.server, parsed.mountpoint, parsed.options)
    }

    pub fn for_server(server: Option<&str>) -> Result<Self, Error> {
        Self::assemble(server_url(server)?, PathBuf::new(), MountOptions::default())
    }

    fn assemble(server: Url, mountpoint: PathBuf, options: MountOptions) -> Result<Self, Error> {
        if !matches!(server.scheme(), "http" | "https") {
            return Err(Error::invalid(format!(
                "server URL must use http or https, got {}",
                server.scheme()
            )));
        }
        if server.host_str().is_none()
            || !server.username().is_empty()
            || server.password().is_some()
            || server.query().is_some()
            || server.fragment().is_some()
        {
            return Err(Error::invalid(
                "server URL must have a host and may include a path prefix",
            ));
        }
        let instance = options.instance.unwrap_or_else(|| instance_name(&server));
        let mut api_root = server.clone();
        {
            let mut path = api_root.path().trim_end_matches('/').to_owned();
            path.push('/');
            api_root.set_path(&path);
        }
        let ws_url = websocket_url(&server)?;
        let cache_capacity = options.cache_capacity.unwrap_or(256 * 1024 * 1024);
        let download_cache = download_cache_dir();
        Ok(Self {
            server,
            api_root,
            ws_url,
            mountpoint,
            instance: sanitize_instance(&instance),
            read_only: options.read_only,
            allow_other: options.allow_other,
            allow_root: options.allow_root,
            cache_capacity,
            download_cache,
            metadata_ttl: std::time::Duration::from_secs(30),
            allow_stale: options.allow_stale,
            library: options.library,
            foreground: options.foreground,
        })
    }

    pub fn api_url(&self, path: &str) -> String {
        format!("{}{}", self.api_root.as_str(), path.trim_start_matches('/'))
    }
}

#[derive(Debug, Clone)]
pub struct ParsedSpec {
    pub server: Url,
    pub mountpoint: PathBuf,
    pub options: MountOptions,
}

/// Parse `[SERVER=][INSTANCE:]MOUNTPOINT[,options]`.
fn parse_mount_spec(spec: &str, server_override: Option<&str>) -> Result<ParsedSpec, Error> {
    let spec = spec.trim();
    if spec.is_empty() {
        return Err(Error::invalid("mount spec is empty".to_owned()));
    }
    let (embedded, rest) = if spec.starts_with("http://") || spec.starts_with("https://") {
        let (server, rest) = spec
            .split_once('=')
            .ok_or_else(|| Error::invalid("expected SERVER=MOUNTPOINT"))?;
        (Some(server), rest)
    } else {
        (None, spec)
    };
    let server = server_url(server_override.or(embedded))?;
    let (mountpoint_text, option_text) = rest.split_once(',').unwrap_or((rest, ""));
    if mountpoint_text.contains('=') {
        return Err(Error::invalid(
            "use an explicit issuer or worker credential option",
        ));
    }
    if mountpoint_text.trim().is_empty() {
        return Err(Error::invalid("mountpoint is empty".to_owned()));
    }
    let (mountpoint_text, instance) = split_instance(mountpoint_text);
    let mut options = MountOptions::default();
    parse_options(option_text, &mut options)?;
    if let Some(instance) = instance {
        options.instance = Some(instance);
    }
    Ok(ParsedSpec {
        server,
        mountpoint: expand_home(mountpoint_text),
        options,
    })
}

fn server_url(server: Option<&str>) -> Result<Url, Error> {
    let env_server = std::env::var(SERVER_ENV).ok();
    let value = server
        .or(env_server
            .as_deref()
            .filter(|value| !value.trim().is_empty()))
        .unwrap_or(DEFAULT_SERVER);
    Url::parse(value).map_err(|error| Error::invalid(format!("invalid server URL: {error}")))
}

fn parse_options(text: &str, options: &mut MountOptions) -> Result<(), Error> {
    for raw in text.split(',') {
        let item = raw.trim();
        if item.is_empty() {
            continue;
        }
        match item {
            "ro" => options.read_only = true,
            "rw" => options.read_only = false,
            "allow_other" => options.allow_other = true,
            "allow_root" => options.allow_root = true,
            "stale=ok" | "allow_stale" => options.allow_stale = true,
            "library" => options.library = true,
            "foreground" => options.foreground = true,
            _ => {
                if let Some(value) = item.strip_prefix("instance=") {
                    options.instance = Some(value.to_owned());
                } else if let Some(value) = item.strip_prefix("cache_size=") {
                    options.cache_capacity = Some(parse_size(value)?);
                } else {
                    let name = item.split_once('=').map_or(item, |(name, _)| name);
                    return Err(Error::invalid(format!("unknown mount option `{name}`")));
                }
            }
        }
    }
    Ok(())
}

fn parse_size(value: &str) -> Result<usize, Error> {
    let value = value.trim();
    let (number, multiplier) = if let Some(number) = value.strip_suffix("GiB") {
        (number, 1024usize * 1024 * 1024)
    } else if let Some(number) = value.strip_suffix("MiB") {
        (number, 1024usize * 1024)
    } else if let Some(number) = value.strip_suffix("KiB") {
        (number, 1024usize)
    } else if let Some(number) = value.strip_suffix('G') {
        (number, 1024usize * 1024 * 1024)
    } else if let Some(number) = value.strip_suffix('M') {
        (number, 1024usize * 1024)
    } else if let Some(number) = value.strip_suffix('K') {
        (number, 1024usize)
    } else {
        (value, 1usize)
    };
    let parsed = number
        .trim()
        .parse::<u64>()
        .map_err(|_| Error::invalid(format!("invalid cache size `{value}`")))?;
    let bytes = parsed
        .checked_mul(u64::try_from(multiplier).unwrap_or(1))
        .ok_or_else(|| Error::invalid(format!("cache size `{value}` is too large")))?;
    usize::try_from(bytes).map_err(|_| Error::invalid(format!("cache size `{value}` is too large")))
}

fn split_instance(mountpoint: &str) -> (&str, Option<String>) {
    if let Some((instance, path)) = mountpoint.split_once(':')
        && path.starts_with('/')
        && !instance.contains('/')
    {
        return (path, Some(instance.to_owned()));
    }
    (mountpoint, None)
}

fn expand_home(value: &str) -> PathBuf {
    if let Some(rest) = value.strip_prefix("~/")
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(value)
}

fn download_cache_dir() -> PathBuf {
    if let Some(base) = std::env::var_os("XDG_CACHE_HOME") {
        return PathBuf::from(base).join("chatfs/downloads");
    }
    std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join(".cache/chatfs/downloads"))
        .unwrap_or_else(|| std::env::temp_dir().join("chatfs-downloads"))
}

pub fn state_directory() -> PathBuf {
    if let Some(base) = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        return base.join("chatfs");
    }
    std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join(".local/state/chatfs"))
        .unwrap_or_else(|| std::env::temp_dir().join("chatfs-state"))
}

pub fn instance_name(server: &Url) -> String {
    let mut host = server.host_str().unwrap_or("server").to_owned();
    if let Some(port) = server.port() {
        host.push('_');
        host.push_str(&port.to_string());
    }
    sanitize_component(&host)
}

fn sanitize_instance(value: &str) -> String {
    let sanitized = sanitize_component(value);
    if sanitized.is_empty() {
        "server".to_owned()
    } else {
        sanitized
    }
}

fn websocket_url(server: &Url) -> Result<Url, Error> {
    let mut url = server.clone();
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme)
        .map_err(|_| Error::invalid("could not derive websocket URL".to_owned()))?;
    let prefix = server.path().trim_end_matches('/');
    url.set_path(&format!("{prefix}/ws"));
    url.set_query(None);
    Ok(url)
}

#[cfg(test)]
#[allow(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn derives_http_and_socket_paths_under_the_server_prefix() {
        let config =
            Config::from_mount_spec("https://chat.example/chat/=work:/tmp/chatfs,ro", None)
                .expect("mount config");
        assert_eq!(config.api_url("api/me"), "https://chat.example/chat/api/me");
        assert_eq!(config.ws_url.as_str(), "wss://chat.example/chat/ws");
        assert_eq!(config.mountpoint, PathBuf::from("/tmp/chatfs"));
        assert_eq!(config.instance, "work");
        assert!(config.read_only);
    }

    #[test]
    fn library_management_requires_explicit_opt_in() {
        let config = |spec| Config::from_mount_spec(spec, Some(DEFAULT_SERVER)).expect("mount");
        assert!(!config("/tmp/chatfs").library);
        assert!(config("/tmp/chatfs,library").library);
    }

    #[test]
    fn rejects_inline_credentials_without_echoing_them() {
        let error = Config::from_mount_spec("/tmp/chatfs=secret", Some(DEFAULT_SERVER))
            .expect_err("inline credential");
        assert!(!error.to_string().contains("secret"));
    }
}
