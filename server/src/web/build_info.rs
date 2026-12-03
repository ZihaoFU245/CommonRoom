use super::{ApiError, App, admission, auth::authenticated_identity, security::check_read_origin};
use axum::{Json, extract::State, http::HeaderMap};
use serde::Serialize;
use std::path::PathBuf;
use tokio::io::AsyncReadExt;

#[derive(Serialize)]
pub(super) struct Version {
    server_version: &'static str,
    server_commit: &'static str,
    ui_build: Option<String>,
}

pub(super) async fn version(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Json<Version>, ApiError> {
    check_read_origin(&app, &headers)?;
    let permit = app.io_permit()?;
    admission::spawn_io(permit, async move {
        authenticated_identity(&app, &headers).await?;
        let index = std::env::var_os("CHAT_UI_INDEX")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("dist/index.html"));
        let ui_build = deployed_build(index).await;
        Ok(Json(Version {
            server_version: env!("CARGO_PKG_VERSION"),
            server_commit: env!("CHAT_COMMIT"),
            ui_build,
        }))
    })
    .await?
}

async fn deployed_build(index: PathBuf) -> Option<String> {
    let mut html = String::new();
    tokio::fs::File::open(index)
        .await
        .ok()?
        .take(32 * 1024)
        .read_to_string(&mut html)
        .await
        .ok()?;
    parse_build(&html).map(str::to_owned)
}

fn parse_build(html: &str) -> Option<&str> {
    let (_, content) = html.split_once("<meta name=\"commonroom-build\" content=\"")?;
    let (build, _) = content.split_once("\">")?;
    (build.len() == 20
        && build
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
    .then_some(build)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{engine::Engine, web::media::tests};
    use axum::http::StatusCode;
    use serde_json::Value;
    use std::path::Path;

    #[tokio::test]
    async fn version_requires_a_browser_session() {
        let app = tests::app(Engine::open(Path::new(":memory:")).unwrap());
        let (status, _) = tests::request(&app, "invalid", "GET", "/api/version", Value::Null).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, body) =
            tests::request(&app, "alice", "GET", "/api/version", Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["server_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(body["server_commit"], env!("CHAT_COMMIT"));
        assert!(body["ui_build"].is_null() || body["ui_build"].is_string());
    }

    #[tokio::test]
    async fn reads_the_current_deployed_index() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index.html");
        assert_eq!(deployed_build(index.clone()).await, None);
        for build in ["0123456789abcdef0123", "aaaaaaaaaaaaaaaaaaaa"] {
            std::fs::write(
                &index,
                format!("<meta name=\"commonroom-build\" content=\"{build}\">"),
            )
            .unwrap();
            assert_eq!(deployed_build(index.clone()).await.as_deref(), Some(build));
        }
        assert_eq!(
            parse_build("<meta name=\"commonroom-build\" content=\"wrong\">"),
            None
        );
    }
}
