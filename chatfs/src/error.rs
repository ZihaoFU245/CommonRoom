use std::fmt;
use std::io;
use std::time::Duration;

use fuser::Errno;

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Json(serde_json::Error),
    Url(url::ParseError),
    Invalid(String),
    NotFound(String),
    Forbidden(String),
    Conflict(String),
    Authentication,
    Uncertain,
    ReadOnly,
    Unsupported(String),
    TooLarge(String),
    Unavailable(String),
    Mount(String),
    Http {
        status: u16,
        code: String,
        message: String,
        retryable: bool,
    },
}

impl Error {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden(message.into())
    }

    pub fn permission(message: impl Into<String>) -> Self {
        Self::Forbidden(message.into())
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict(message.into())
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::Unsupported(message.into())
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::TooLarge(message.into())
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::Unavailable(message.into())
    }

    pub fn retryable(&self) -> Option<Duration> {
        match self {
            Self::Unavailable(_) => Some(Duration::from_millis(500)),
            Self::Http {
                retryable: true, ..
            } => Some(Duration::from_millis(750)),
            _ => None,
        }
    }

    pub fn errno(&self) -> Errno {
        match self {
            Self::Io(error) => Errno::from_i32(error.raw_os_error().unwrap_or(libc::EIO)),
            Self::Json(_) | Self::Url(_) | Self::Invalid(_) | Self::Unsupported(_) => Errno::EINVAL,
            Self::NotFound(_) => Errno::ENOENT,
            Self::Forbidden(_) | Self::Authentication => Errno::EACCES,
            Self::Uncertain => Errno::EIO,
            Self::Conflict(_) => Errno::EEXIST,
            Self::ReadOnly => Errno::EROFS,
            Self::TooLarge(_) => Errno::EFBIG,
            Self::Unavailable(_) => Errno::ENETUNREACH,
            Self::Mount(_) => Errno::EIO,
            Self::Http { status, .. } => match *status {
                401 | 403 => Errno::EACCES,
                404 => Errno::ENOENT,
                409 => Errno::EEXIST,
                413 => Errno::EFBIG,
                429 => Errno::EAGAIN,
                _ => Errno::EIO,
            },
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(error) => write!(formatter, "{error}"),
            Self::Json(error) => write!(formatter, "invalid JSON: {error}"),
            Self::Url(error) => write!(formatter, "invalid URL: {error}"),
            Self::Invalid(message) => write!(formatter, "{message}"),
            Self::NotFound(message) => write!(formatter, "not found: {message}"),
            Self::Forbidden(message) => write!(formatter, "permission denied: {message}"),
            Self::Conflict(message) => write!(formatter, "conflict: {message}"),
            Self::Authentication => write!(formatter, "CommonRoom sign-in required"),
            Self::Uncertain => write!(
                formatter,
                "action outcome is uncertain; check CommonRoom before trying again"
            ),
            Self::ReadOnly => write!(formatter, "filesystem is mounted read-only"),
            Self::Unsupported(message) => write!(formatter, "unsupported: {message}"),
            Self::TooLarge(message) => write!(formatter, "too large: {message}"),
            Self::Unavailable(message) => write!(formatter, "server unavailable: {message}"),
            Self::Mount(message) => write!(formatter, "cannot mount: {message}"),
            Self::Http {
                status,
                code,
                message,
                ..
            } => {
                if code.is_empty() {
                    write!(formatter, "server returned HTTP {status}: {message}")
                } else {
                    write!(
                        formatter,
                        "server returned HTTP {status} ({code}): {message}"
                    )
                }
            }
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            Self::Json(error) => Some(error),
            Self::Url(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

impl From<url::ParseError> for Error {
    fn from(error: url::ParseError) -> Self {
        Self::Url(error)
    }
}

impl From<Error> for Errno {
    fn from(error: Error) -> Self {
        error.errno()
    }
}

pub type Result<T> = std::result::Result<T, Error>;
