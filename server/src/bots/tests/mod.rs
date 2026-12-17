use super::*;
use crate::web::{self, commands};
use crate::{config::Config, engine::Engine};
use axum::{
    body::{Body, to_bytes},
    http::{Request, header},
};
use std::{
    path::Path,
    sync::{Arc, RwLock},
};
use tower::ServiceExt;
mod auth;
mod browser_writes;
#[path = "commands.rs"]
mod command_tests;
#[path = "discovery.rs"]
mod discovery_tests;
#[path = "issuance.rs"]
mod issuance_tests;
#[path = "media.rs"]
mod media_tests;
mod messages;
mod native_control;
mod socket_delivery;
mod socket_v2;
mod versioning;

static ISSUERS: std::sync::OnceLock<std::sync::Mutex<std::collections::BTreeMap<String, String>>> =
    std::sync::OnceLock::new();
fn issuer(app: &App) -> String {
    let id = app.engine_read().unwrap().data.users["helper"].id.clone();
    ISSUERS.get().unwrap().lock().unwrap()[&id].clone()
}
fn context(app: &App, token: &str) -> Context {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    Context::authenticate(app, &headers).unwrap()
}

fn test_credentials(engine: &mut Engine, name: &str, label: &str) -> (String, String) {
    let issuer = engine
        .execute(None, None, &format!("/bot token new {name} {label}-issuer"))
        .unwrap()
        .lines()
        .last()
        .unwrap()
        .to_owned();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        format!("Bearer {issuer}").parse().unwrap(),
    );
    let context = crate::bots::auth::Context::from_headers(engine, &headers).unwrap();
    let was_su = engine.groups(Some(name)).iter().any(|g| g == "su");
    if !was_su {
        engine
            .execute(None, None, &format!("/grant {name} su"))
            .unwrap();
    }
    let response = engine
        .issue_bot_credential(
            &context,
            crate::bots::models::CredentialInput {
                label: label.into(),
                expires: crate::bots::now() + 86400,
                conversations: None,
                operations: crate::bots::models::OPERATIONS
                    .iter()
                    .map(|s| (*s).into())
                    .collect(),
                replace: None,
            },
        )
        .unwrap();
    if !was_su {
        engine
            .execute(None, None, &format!("/revoke {name} su"))
            .unwrap();
    }
    (issuer, response["token"].as_str().unwrap().to_owned())
}

fn fixture() -> (App, String) {
    fixture_with_engine(Engine::open(Path::new(":memory:")).unwrap())
}
fn fixture_with_engine(mut engine: Engine) -> (App, String) {
    engine
        .provision("admin", "hash".into(), true, false)
        .unwrap();
    engine
        .execute(Some("admin"), None, "/new room support")
        .unwrap();
    engine.execute(None, None, "/new room secret").unwrap();
    engine
        .execute(Some("admin"), Some("support"), "/bot new helper")
        .unwrap();
    let (issuer_token, secret) = test_credentials(&mut engine, "helper", "test");
    ISSUERS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(engine.data.users["helper"].id.clone(), issuer_token);
    let (changes, _) = tokio::sync::broadcast::channel(16);
    (
        App {
            media: None,
            engine: Arc::new(RwLock::new(engine)),
            attempts: Default::default(),
            changes,
            config: Arc::new(Config::default()),
            admission: Default::default(),
            io_jobs: Arc::new(tokio::sync::Semaphore::new(64)),
            password_jobs: Arc::new(tokio::sync::Semaphore::new(2)),
            snapshots: Default::default(),
            mutations: Default::default(),
            bot_runtimes: Default::default(),
            stopping: Default::default(),
            shutdown: Default::default(),
        },
        secret,
    )
}
async fn scoped_worker(app: &App, label: &str, ids: &[&str], operations: &[&str]) -> String {
    let (status, result) = request(
        app,
        Some(&issuer(app)),
        "POST",
        "/api/bot/credentials",
        json!({
            "label":label, "expires":crate::bots::now()+3600,
            "conversations":ids, "operations":operations,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    result["token"].as_str().unwrap().to_owned()
}

async fn request(
    app: &App,
    secret: Option<&str>,
    method: &str,
    path: &str,
    value: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    request_body(app, secret, method, path, Body::from(value.to_string())).await
}

async fn request_body(
    app: &App,
    secret: Option<&str>,
    method: &str,
    path: &str,
    body: Body,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::CONTENT_TYPE, "application/json");
    if method == "POST" && path == "/api/bot/commands" {
        builder = builder.header("idempotency-key", uuid::Uuid::new_v4().to_string());
    }
    if let Some(secret) = secret {
        builder = builder
            .header(header::AUTHORIZATION, format!("Bearer {secret}"))
            .header("bot-api-version", "2");
    }
    let response = web::router(app.clone())
        .oneshot(builder.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 8 * 1024 * 1024)
        .await
        .unwrap();
    let value = serde_json::from_slice(&body)
        .unwrap_or_else(|_| json!({"raw":String::from_utf8_lossy(&body)}));
    (status, value)
}

#[tokio::test]
async fn removed_remote_config_is_rejected_by_browser_and_engine() {
    let (app, _) = fixture();
    app.engine()
        .unwrap()
        .login("operator".into(), "admin", "hash", None)
        .unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, "chat_session=operator".parse().unwrap());
    for command in [
        "/bot config set helper prompt test",
        "/bot config fetch helper",
    ] {
        for prefix in ["", "/sudo "] {
            let input = commands::Input {
                markdown: false,
                id: 1,
                room: None,
                text: format!("{prefix}{command}"),
            };
            assert!(
                commands::execute_input(&app, &headers, "admin", &input)
                    .await
                    .is_err()
            );
            assert!(
                app.engine()
                    .unwrap()
                    .execute(None, None, &input.text)
                    .is_err()
            );
        }
    }
    assert!(!crate::commands::help(true, true).contains("config fetch"));
}

fn conversation(app: &App) -> String {
    app.engine_read().unwrap().data.rooms["support"].id.clone()
}
async fn send(
    app: &App,
    token: &str,
    key: &str,
    input: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/messages")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .header("bot-api-version", "2")
                .header("idempotency-key", key)
                .body(Body::from(input.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.headers()["bot-api-version"], "2");
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 65536).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

async fn history_request(
    app: &App,
    token: Option<&str>,
    path: &str,
) -> (StatusCode, serde_json::Value) {
    if let Some(token) = token {
        return request(app, Some(token), "GET", path, json!({})).await;
    }
    let response = web::router(app.clone())
        .oneshot(
            Request::builder()
                .uri(path)
                .header(header::COOKIE, "chat_session=browser-history")
                .header(header::ORIGIN, "http://localhost:5173")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 65536).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap())
}
