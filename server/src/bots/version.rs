//! Bot API v2 negotiation: one header selects the machine contract on shared
//! browser paths and on the WebSocket upgrade.
use super::error::{Code, Error};
use axum::{
    body::{Body, to_bytes},
    extract::Request,
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use serde_json::Value;

pub(crate) const VERSION: &str = "2";
pub(crate) const HEADER: &str = "bot-api-version";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    Shared,
    BotOnly,
}

pub(crate) type Routes = std::collections::BTreeMap<String, Vec<(axum::http::Method, Access)>>;

pub(crate) fn allowed_methods(request: &Request) -> Option<&[(axum::http::Method, Access)]> {
    use axum::extract::MatchedPath;
    let route = request.extensions().get::<MatchedPath>()?;
    let routes = request.extensions().get::<std::sync::Arc<Routes>>()?;
    routes.get(route.as_str()).map(Vec::as_slice)
}

pub(crate) fn access(request: &Request) -> Option<Access> {
    use axum::http::Method;
    allowed_methods(request)?
        .iter()
        .find_map(|(method, access)| {
            (method == request.method()
                || (*method == Method::GET && *request.method() == Method::HEAD))
                .then_some(*access)
        })
}

fn negotiate(headers: &HeaderMap) -> Result<(), Error> {
    let mut values = headers.get_all(HEADER).iter();
    let Some(value) = values.next() else {
        return Err(Error::new(
            Code::MissingVersion,
            format!("{HEADER} header is required; use {VERSION}."),
        ));
    };
    if values.next().is_some() {
        return Err(Error::new(
            Code::InvalidVersion,
            format!("Exactly one {HEADER} header is required."),
        ));
    }
    let value = value.to_str().map_err(|_| {
        Error::new(
            Code::InvalidVersion,
            format!("{HEADER} must be the integer {VERSION}."),
        )
    })?;
    if value == VERSION {
        return Ok(());
    }
    if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) {
        Err(Error::new(
            Code::UnsupportedVersion,
            format!("Bot API version {value} is not supported; use {VERSION}."),
        ))
    } else {
        Err(Error::new(
            Code::InvalidVersion,
            format!("{HEADER} must be the integer {VERSION}."),
        ))
    }
}

/// Typed machine rejection for failures raised outside the versioned handler
/// stack (admission, body deadlines, connection bookkeeping).
pub(crate) fn rejection(machine: bool, status: StatusCode, message: &'static str) -> Response {
    if !machine {
        return crate::web::error(status, message).into_response();
    }
    let code = match status {
        StatusCode::UNAUTHORIZED => Code::Unauthorized,
        StatusCode::FORBIDDEN => Code::Forbidden,
        StatusCode::NOT_FOUND => Code::NotFound,
        StatusCode::METHOD_NOT_ALLOWED => Code::MethodNotAllowed,
        StatusCode::CONFLICT => Code::Conflict,
        StatusCode::PAYLOAD_TOO_LARGE => Code::PayloadTooLarge,
        StatusCode::TOO_MANY_REQUESTS => Code::RateLimited,
        StatusCode::REQUEST_TIMEOUT => Code::Unavailable,
        _ => Code::InvalidRequest,
    };
    let mut response = Error::new(code, message).into_response();
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(HEADER, HeaderValue::from_static(VERSION));
    response
}
fn versioned(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(HEADER, HeaderValue::from_static(VERSION));
    response
}

/// Mounted only on registered bot-capable routes. Browser requests pass through
/// untouched; requests that carry a machine credential must select v2.
pub(crate) async fn enforce(request: Request, next: Next) -> Response {
    let machine = crate::web::auth::machine(request.headers());
    let bot_only = access(&request) == Some(Access::BotOnly);
    if !machine && !bot_only {
        if request.headers().contains_key(HEADER) {
            return versioned(
                Error::new(Code::Unauthorized, "Bot credential required.").into_response(),
            );
        }
        return next.run(request).await;
    }
    if let Err(error) = negotiate(request.headers()) {
        return versioned(error.into_response());
    }
    let response = next.run(request).await;
    if !(response.status().is_client_error() || response.status().is_server_error()) {
        return versioned(response);
    }
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 65536).await.unwrap_or_default();
    let typed =
        serde_json::from_slice::<Value>(&bytes).is_ok_and(|v| v["error"]["code"].is_string());
    let response = if typed {
        Response::from_parts(parts, Body::from(bytes))
    } else {
        let code = match parts.status {
            StatusCode::UNAUTHORIZED => Code::Unauthorized,
            StatusCode::FORBIDDEN => Code::Forbidden,
            StatusCode::NOT_FOUND => Code::NotFound,
            StatusCode::METHOD_NOT_ALLOWED => Code::MethodNotAllowed,
            StatusCode::CONFLICT => Code::Conflict,
            StatusCode::TOO_MANY_REQUESTS => Code::RateLimited,
            StatusCode::PAYLOAD_TOO_LARGE => Code::PayloadTooLarge,
            StatusCode::BAD_REQUEST
            | StatusCode::UNSUPPORTED_MEDIA_TYPE
            | StatusCode::UNPROCESSABLE_ENTITY => Code::InvalidRequest,
            _ => Code::Unavailable,
        };
        let mut result = Error::new(
            code,
            parts.status.canonical_reason().unwrap_or("Request failed."),
        )
        .into_response();
        // Keep ingress security headers and the framework's precise 400/422 status.
        *result.status_mut() = parts.status;
        for (name, value) in &parts.headers {
            if name != axum::http::header::CONTENT_LENGTH
                && name != axum::http::header::CONTENT_TYPE
            {
                result.headers_mut().insert(name, value.clone());
            }
        }
        result
    };
    versioned(response)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn headers(version: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(version) = version {
            headers.insert(HEADER, HeaderValue::from_str(version).unwrap());
        }
        headers
    }

    #[test]
    fn selects_only_the_exact_supported_version() {
        assert!(negotiate(&headers(Some(VERSION))).is_ok());
        assert_eq!(
            negotiate(&headers(None)).unwrap_err().code,
            Code::MissingVersion
        );
        for value in ["", "v2", " 2", "2 ", "two"] {
            assert_eq!(
                negotiate(&headers(Some(value))).unwrap_err().code,
                Code::InvalidVersion
            );
        }
        for value in ["1", "0", "3", "18446744073709551616"] {
            assert_eq!(
                negotiate(&headers(Some(value))).unwrap_err().code,
                Code::UnsupportedVersion
            );
        }
        let mut repeated = headers(Some(VERSION));
        repeated.append(HEADER, HeaderValue::from_static(VERSION));
        assert_eq!(negotiate(&repeated).unwrap_err().code, Code::InvalidVersion);
    }
}
