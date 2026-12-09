use super::*;
use futures_util::{SinkExt, StreamExt};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{Message as ClientMessage, client::IntoClientRequest};

async fn serve(
    app: &App,
) -> (
    std::net::SocketAddr,
    tokio::task::JoinHandle<std::io::Result<()>>,
    tokio::sync::oneshot::Sender<()>,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(crate::web::http_server::serve(
        listener,
        web::router(app.clone()),
        app.config.server.clone(),
        app.admission.metrics.clone(),
        {
            let app = app.clone();
            async move {
                let _ = stopped.await;
                app.stopping
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                app.shutdown.notify_waiters();
            }
        },
    ));
    (address, server, stop)
}

#[tokio::test]
async fn issuer_clear_disconnects_a_live_worker() {
    let (app, worker) = fixture();
    let (address, server, stop) = serve(&app).await;
    let mut upgrade = format!("ws://{address}/ws").into_client_request().unwrap();
    upgrade.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {worker}").parse().unwrap(),
    );
    upgrade
        .headers_mut()
        .insert("bot-api-version", "2".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(upgrade).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(first.to_text().unwrap()).unwrap()["kind"],
        "snapshot"
    );

    assert_eq!(
        request_body(
            &app,
            Some(&issuer(&app)),
            "DELETE",
            "/api/bot/credentials",
            Body::empty()
        )
        .await
        .0,
        StatusCode::OK
    );
    tokio::time::timeout(Duration::from_secs(3), async {
        while let Some(Ok(frame)) = socket.next().await {
            if frame.is_close() {
                break;
            }
            if let ClientMessage::Text(text) = frame {
                assert_eq!(
                    serde_json::from_str::<Value>(&text).unwrap()["kind"],
                    "error"
                );
            }
        }
    })
    .await
    .unwrap();
    stop.send(()).unwrap();
    server.await.unwrap().unwrap();
}

#[tokio::test]
async fn bot_socket_requires_version_and_streams_scoped_deltas_and_controls() {
    let (app, _) = fixture();
    let id = conversation(&app);
    app.engine()
        .unwrap()
        .execute(Some("admin"), None, "/tell helper outside the worker scope")
        .unwrap();
    let token = scoped_worker(&app, "socket-v2", &[&id], &["read", "send", "activity"]).await;
    app.engine()
        .unwrap()
        .login("stop-test".into(), "admin", "hash", None)
        .unwrap();
    let (address, server, stop) = serve(&app).await;
    let missing = format!("ws://{address}/ws").into_client_request().unwrap();
    let mut missing = missing;
    missing.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    assert!(tokio_tungstenite::connect_async(missing).await.is_err());

    let mut request = format!("ws://{address}/ws?delta=1")
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        header::AUTHORIZATION,
        format!("Bearer {token}").parse().unwrap(),
    );
    request
        .headers_mut()
        .insert("bot-api-version", "2".parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let snapshot: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert_eq!(snapshot["kind"], "snapshot");
    assert_eq!(snapshot["account"]["username"], "helper");
    assert_eq!(snapshot["rooms"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["rooms"][0]["name"], "support");
    assert_eq!(snapshot["private_peers"], json!([]));
    assert_eq!(snapshot["private_access"], json!({}));
    assert_eq!(snapshot["direct"], json!([]));
    app.engine()
        .unwrap()
        .execute(Some("admin"), Some("support"), "live delta")
        .unwrap();
    app.changes
        .send(crate::web::Change::Conversation(id.clone()))
        .unwrap();
    let delta = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if let ClientMessage::Text(text) = frame {
                let value: Value = serde_json::from_str(&text).unwrap();
                if matches!(
                    value["kind"].as_str(),
                    Some("conversation" | "conversation_delta")
                ) && value["id"] == id
                {
                    return value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert!(matches!(
        delta["kind"].as_str(),
        Some("conversation" | "conversation_delta")
    ));
    socket
        .send(ClientMessage::Text(
            serde_json::json!({"kind":"activity","conversation_id":id,"state":"working","run_id":"run-2"})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let ack = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if let ClientMessage::Text(text) = frame {
                let value: Value = serde_json::from_str(&text).unwrap();
                if matches!(value["kind"].as_str(), Some("config_ack" | "error")) {
                    return value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(ack["kind"], "config_ack", "{ack}");
    let router = web::router(app.clone());
    let interrupt = |run: &str, session: bool| {
        let request = Request::post("/api/bot-interrupt")
            .header(header::ORIGIN, "http://localhost:5173")
            .header(header::CONTENT_TYPE, "application/json");
        let request = if session {
            request.header(header::COOKIE, "chat_session=stop-test")
        } else {
            request
        };
        request
            .body(Body::from(
                json!({
                    "account_id": snapshot["account"]["id"],
                    "conversation_id": id,
                    "run_id": run
                })
                .to_string(),
            ))
            .unwrap()
    };
    for (run, session, status) in [
        ("run-2", false, StatusCode::UNAUTHORIZED),
        ("run-1", true, StatusCode::CONFLICT),
        ("run-2", true, StatusCode::OK),
    ] {
        let response = router
            .clone()
            .oneshot(interrupt(run, session))
            .await
            .unwrap();
        assert_eq!(response.status(), status);
    }
    let signal = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if let ClientMessage::Text(text) = frame {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["kind"] == "interrupt" {
                    return value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(signal["conversation_id"], id);
    assert_eq!(signal["run_id"], "run-2");
    assert_eq!(signal["requester"]["username"], "admin");
    app.engine()
        .unwrap()
        .execute(None, None, "/revoke helper #support r:message.read")
        .unwrap();
    app.changes.send(crate::web::Change::All).unwrap();
    let denied = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            let frame = socket.next().await.unwrap().unwrap();
            if let ClientMessage::Text(text) = frame {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["kind"] == "snapshot" {
                    return value;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(denied["rooms"], serde_json::json!([]));
    assert_eq!(denied["conversations"], serde_json::json!([]));
    let _ = stop.send(());
    let _ = tokio::time::timeout(Duration::from_secs(3), server).await;
}
