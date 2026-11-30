use super::auth::identity;
#[path = "credential_commands.rs"]
mod credentials;
use super::*;
use crate::engine::EngineError;
use crate::engine::sudo_command;
use axum::http::HeaderMap;
pub(super) use credentials::change_password;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Input {
    pub(crate) id: u64,
    pub(crate) room: Option<String>,
    pub(crate) text: String,
    #[serde(default)]
    pub(crate) markdown: bool,
}
#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum BrowserInput {
    Operation(super::browser_messages::Input),
    Text(Input),
}

impl BrowserInput {
    pub(super) fn id(&self) -> u64 {
        match self {
            Self::Operation(input) => input.id,
            Self::Text(input) => input.id,
        }
    }

    pub(super) async fn execute(
        self,
        app: &App,
        headers: &HeaderMap,
        user: &str,
    ) -> Result<(String, Option<Change>), String> {
        match self {
            Self::Text(input) => execute_input(app, headers, user, &input).await,
            Self::Operation(input) => {
                let permit = app.io_permit()?;
                let app = app.clone();
                let headers = headers.clone();
                let user = user.to_owned();
                super::admission::spawn_io(permit, async move {
                    super::browser_messages::execute_operation(&app, headers, user, input).await
                })
                .await
                .map_err(EngineError::unavailable)?
                .map_err(String::from)
            }
        }
    }
}

pub(crate) async fn execute_input(
    app: &App,
    headers: &HeaderMap,
    user: &str,
    input: &Input,
) -> Result<(String, Option<Change>), String> {
    crate::limits::validate_input(&input.text)?;
    let permit = app.io_permit()?;
    let app = app.clone();
    let headers = headers.clone();
    let user = user.to_owned();
    let input = input.clone();
    super::admission::spawn_io(
        permit,
        async move { dispatch(&app, headers, user, input).await },
    )
    .await
    .map_err(EngineError::unavailable)?
    .map_err(String::from)
}

// Keep domain errors typed until execute_input renders the socket reply.
async fn dispatch(
    app: &App,
    headers: HeaderMap,
    user: String,
    input: Input,
) -> Result<(String, Option<Change>), EngineError> {
    let inner = sudo_command(&input.text)?.unwrap_or(&input.text);
    match crate::commands::execution(inner) {
        crate::commands::Execution::Cleanup => {
            return super::cleanup_commands::execute(app, headers, user, input).await;
        }
        crate::commands::Execution::Message => {
            return super::browser_messages::execute_text(app, headers, user, input).await;
        }
        _ => {}
    }
    if super::query_commands::supports(&input.text)? {
        return super::query_commands::execute(app, headers, user, input).await;
    }
    if let Some(request) = credentials::parse(&input)? {
        return credentials::execute(app, headers, user, request).await;
    }
    if crate::engine::native_metadata_command(inner) {
        return super::metadata_commands::execute(app, headers, user, input).await;
    }
    let (_, reply) = capture(app, headers, user.clone(), &input, {
        let view = input.room.clone();
        move |engine, text| engine.reject_command(Some(&user), view.as_deref(), text)
    })
    .await?;
    Ok((reply, None))
}

/// Elevation lasts only for this synchronous phase. Every preparation phase
/// checks the credential and sudo grant again; owned plans carry no authority.
pub(super) fn phase<T>(
    engine: &mut Engine,
    identity: &auth::Identity,
    input: &Input,
    operation: impl FnOnce(&mut Engine, &str) -> Result<T, EngineError>,
) -> Result<T, EngineError> {
    identity.verify(engine)?;
    let elevated = sudo_command(&input.text)?;
    engine.with_command_authority(
        Some(&identity.user),
        input.room.as_deref(),
        elevated.is_some(),
        |engine| operation(engine, elevated.unwrap_or(&input.text)),
    )
}

pub(super) async fn capture<T: Send + 'static>(
    app: &App,
    headers: HeaderMap,
    user: String,
    input: &Input,
    operation: impl FnOnce(&Engine, &str) -> Result<T, EngineError> + Send + 'static,
) -> Result<(auth::Identity, T), EngineError> {
    let config = app.config.clone();
    let input = input.clone();
    let identify = move |engine: &Engine| identify_browser(engine, config, headers, user);
    if sudo_command(&input.text)?.is_some() {
        let ordering = app.mutations.conversations(vec![]).await?;
        app.with_conversation(&ordering, move |engine| {
            let identity = identify(engine)?;
            let result = phase(engine, &identity, &input, |engine, text| {
                operation(engine, text)
            })?;
            Ok((identity, result))
        })
        .await
    } else {
        app.inspect_engine(move |engine, _| {
            let identity = identify(engine)?;
            let result = operation(engine, &input.text)?;
            Ok((identity, result))
        })
        .await
    }
}

pub(super) fn identify_browser(
    engine: &Engine,
    config: std::sync::Arc<Config>,
    headers: HeaderMap,
    user: String,
) -> Result<auth::Identity, EngineError> {
    if identity(engine, &config, &headers).as_deref() != Some(&user) {
        return Err("Please log in.".into());
    }
    let account = engine
        .active_account_id(&user)
        .ok_or("Account unavailable.")?
        .to_owned();
    Ok(auth::Identity {
        headers,
        user,
        account,
        config,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
#[path = "elevated_write_tests.rs"]
mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod operation_tests {
    use super::*;
    use crate::web::media::tests::app;

    #[tokio::test]
    async fn browser_operations_use_action_grants_and_keep_text_commands_separate() {
        let app = app(Engine::open(std::path::Path::new(":memory:")).unwrap());
        {
            let mut engine = app.engine().unwrap();
            engine.execute(None, None, "/room new lobby").unwrap();
            engine
                .execute(Some("alice"), None, "/tell bob existing")
                .unwrap();
            engine.execute(None, None, "/revoke bob user").unwrap();
            for permission in [
                "r:message.read",
                "w:message.create",
                "w:message.edit.own",
                "w:message.retract.own",
                "w:message.react",
            ] {
                engine
                    .execute(None, None, &format!("/grant bob #lobby {permission}"))
                    .unwrap();
            }
            for permission in ["r:message.read", "w:message.create"] {
                engine
                    .execute(
                        None,
                        None,
                        &format!("/grant bob @private:alice:bob {permission}"),
                    )
                    .unwrap();
            }
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            "chat_session=bob".parse().unwrap(),
        );
        let execute = |value| {
            let input: BrowserInput = serde_json::from_value(value).unwrap();
            let app = &app;
            let headers = &headers;
            async move { input.execute(app, headers, "bob").await }
        };
        let send = |room, operation| execute(json!({"id":1, "room":room, "operation":operation}));
        send(
            "lobby",
            json!({"kind":"send", "text":"/tell alice literal content"}),
        )
        .await
        .unwrap();
        let original = app
            .engine_read()
            .unwrap()
            .history("bob", "lobby")
            .unwrap()
            .messages[0]
            .clone();
        assert_eq!(original.text, "/tell alice literal content");
        assert!(
            execute(
                json!({"id":2, "room":"lobby", "text":format!("/edit {} denied", original.id)})
            )
            .await
            .is_err()
        );
        for operation in [
            json!({"kind":"edit", "id":original.id, "text":"updated"}),
            json!({"kind":"react", "id":original.id, "reaction":"👍"}),
            json!({"kind":"reply", "id":original.id, "text":"reply"}),
        ] {
            assert!(send("@direct:alice", operation.clone()).await.is_err());
            send("lobby", operation).await.unwrap();
        }
        {
            let engine = app.engine_read().unwrap();
            let history = engine.history("bob", "lobby").unwrap();
            assert_eq!(history.messages[0].text, "updated");
            assert!(history.messages[0].reactions["👍"].contains("bob"));
            assert_eq!(history.messages[1].reply.as_ref().unwrap().id, original.id);
        }
        send("lobby", json!({"kind":"retract", "id":original.id}))
            .await
            .unwrap();
        send(
            "@direct:alice",
            json!({"kind":"send", "text":"private", "recipient":"alice"}),
        )
        .await
        .unwrap();
        let new_direct = json!({"kind":"send", "text":"first direct message", "recipient":"carol"});
        assert!(send("@direct:carol", new_direct.clone()).await.is_err());
        {
            let mut engine = app.engine().unwrap();
            for permission in ["w:private.create", "w:message.create"] {
                engine
                    .execute(None, None, &format!("/grant bob @global {permission}"))
                    .unwrap();
            }
        }
        send("@direct:carol", new_direct).await.unwrap();
        let engine = app.engine_read().unwrap();
        assert_eq!(engine.history("bob", "lobby").unwrap().messages.len(), 1);
        assert_eq!(
            engine
                .history("bob", "@direct:alice")
                .unwrap()
                .messages
                .last()
                .unwrap()
                .text,
            "private"
        );
        assert_eq!(
            engine.history("carol", "@direct:bob").unwrap().messages[0].text,
            "first direct message",
        );
    }
}
