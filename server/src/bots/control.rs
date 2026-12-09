//! Native server commands and verified source facts; workers own their command ACLs.
use super::{
    auth::Context,
    error::{Code, Error},
};
use crate::{engine::authorization::Action, web::App};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::HeaderMap,
};
use serde::Deserialize;
use serde_json::{Value, json};

// Browser-local controls, password/provisioning jobs and worker administration
// remain on their own authenticated control paths, outside model command tools.
pub(crate) fn supported_command(name: &str) -> bool {
    matches!(
        name,
        "/user"
            | "/room"
            | "/help"
            | "/man"
            | "/whoami"
            | "/ls"
            | "/members"
            | "/history"
            | "/new"
            | "/add"
            | "/kick"
            | "/join"
            | "/leave"
            | "/rm"
            | "/owner"
            | "/react"
            | "/reply"
            | "/retract"
            | "/edit"
            | "/clean"
            | "/tell"
            | "/enable"
            | "/disable"
            | "/grant"
            | "/revoke"
            | "/permissions"
            | "/rename"
            | "/system"
            | "/sudo"
    )
}
fn model_commands(
    engine: &crate::engine::Engine,
    user: &str,
    view: &str,
) -> Vec<crate::commands::Command> {
    engine
        .commands_for(Some(user), Some(view))
        .into_iter()
        .filter(|command| {
            supported_command(command.name)
                && (command.name != "/sudo" || !command.subcommands.is_empty())
        })
        .map(describe_command)
        .collect()
}
fn describe_command(mut command: crate::commands::Command) -> crate::commands::Command {
    if command.name == "/user" {
        command.usage = "/user ls [scope] | get who [key] [scope] | set who key value [scope] | rename [who] name | delete who | enable who | disable who";
    }
    let children: &[(&str, &str, &str)] = match command.name {
        "/system" => &[
            (
                "configs",
                "/system configs",
                "Show active server configuration",
            ),
            (
                "metrics",
                "/system metrics [--txt]",
                "Show lifetime cache and database metrics",
            ),
        ],
        "/user" => &[
            ("ls", "/user ls [scope]", "List users in a scope"),
            ("get", "/user get who [key] [scope]", "Read user metadata"),
            (
                "set",
                "/user set who key value [scope]",
                "Set user metadata",
            ),
            (
                "rename",
                "/user rename [who] name",
                "Rename an authorized account",
            ),
            ("delete", "/user delete who", "Delete an authorized account"),
            ("enable", "/user enable who", "Enable an account"),
            ("disable", "/user disable who", "Disable an account"),
        ],
        "/room" => &[
            ("ls", "/room ls", "List rooms"),
            ("new", "/room new #name", "Create a room when granted"),
            ("delete", "/room delete #name", "Delete an authorized room"),
            (
                "rename",
                "/room rename #name new-name",
                "Rename an authorized room",
            ),
            ("join", "/room join #name", "Open a room"),
            ("leave", "/room leave [#name]", "Leave a room"),
            ("add", "/room add user [#name]", "Invite a user"),
            ("kick", "/room kick user [#name]", "Remove a user"),
            ("owner", "/room owner user [#name]", "Transfer ownership"),
        ],
        _ => &[],
    };
    if command.name == "/sudo" {
        command
            .subcommands
            .retain(|child| supported_command(child.name));
        command.subcommands = command
            .subcommands
            .into_iter()
            .map(describe_command)
            .collect();
    } else {
        command.subcommands = children
            .iter()
            .map(|&(name, usage, description)| crate::commands::Command {
                name,
                usage,
                description,
                section: command.section,
                requirements: command.requirements,
                admin: command.admin,
                subcommands: Vec::new(),
            })
            .collect();
    }
    command
}
fn server_command_json(command: &crate::commands::Command, name: &str) -> Value {
    let mut value = json!({"name":name,"usage":command.usage,"description":command.description});
    if !command.subcommands.is_empty() {
        value["subcommands"] = json!(
            command
                .subcommands
                .iter()
                .map(|child| server_command_json(child, child.name.trim_start_matches('/')))
                .collect::<Vec<_>>()
        );
    }
    value
}
// Use the engine's server-only command view. A missing engine view also
// admits commands granted only on some other target (as in the console).
pub(crate) const GLOBAL_COMMAND_VIEW: &str = "@command";

fn command_view(
    engine: &crate::engine::Engine,
    context: &Context,
    id: Option<&str>,
) -> Result<(String, String), Error> {
    let user = command_account(engine, context)?;
    let view = match id {
        Some(id) => engine.bot_target(&user, id, Action::Read)?.view,
        None => GLOBAL_COMMAND_VIEW.to_owned(),
    };
    Ok((user, view))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CommandsQuery {
    conversation_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MessageContextQuery {
    conversation_id: String,
    message_id: String,
}
pub(super) async fn message_context(
    State(app): State<App>,
    headers: HeaderMap,
    Query(input): Query<MessageContextQuery>,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_async(&app, &headers).await?;
        let (revision, store) = app.inspect_engine({
            let context = context.clone(); let id = input.conversation_id.clone();
            move |engine, _| -> Result<_, Error> {
                let user = context.user(engine)?;
                context.permits(engine, "config", crate::bots::auth::Scope::Conversation(&id))?;
                context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&id))?;
                Ok((engine.bot_target(&user, &id, Action::Read)?.revision, engine.history_store().clone()))
            }
        }).await?;
        let message = store.locate_async(&input.message_id).await?
            .filter(|(id, _)| id == &input.conversation_id).map(|(_, message)| message)
            .ok_or_else(|| Error::new(Code::NotFound, "Source message not found."))?;
        store.ensure_available_async().await?;
        app.inspect_engine(move |engine, _| -> Result<_, Error> {
            let user = context.user(engine)?;
            context.permits(engine, "config", crate::bots::auth::Scope::Conversation(&input.conversation_id))?;
            context.permits(engine, "read", crate::bots::auth::Scope::Conversation(&input.conversation_id))?;
            if engine.bot_target(&user, &input.conversation_id, Action::Read)?.revision != revision {
                return Err(Error::new(Code::Conflict, "Source message changed; retry authorization."));
            }
        let author = engine.active_account_name(&message.author_id)
            .ok_or_else(||Error::new(Code::Forbidden,"Source account unavailable."))?;
        let target = engine.bot_target(&user,&input.conversation_id,Action::Read)?;
        let permissions = engine.allows(Some(&user),&target.scope,Action::PolicyRead)
            .then(||engine.effective(Some(author),&target.scope).names());
        let owner_id = engine.bot_owner_id(&context.account);
        Ok(json!({"author":{"id":message.author_id,"username":author,"groups":engine.groups(Some(author)),"permissions":permissions},"bot":{"id":context.account,"groups":engine.groups(Some(&user)),"owner_id":owner_id,"owner":engine.bot_owner(&context.account)}}))
        }).await.map(Json)
    }).await.map_err(Error::storage)?
}
pub(super) async fn commands(
    State(app): State<App>,
    headers: HeaderMap,
    Query(input): Query<CommandsQuery>,
) -> Result<Json<Value>, Error> {
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_async(&app, &headers).await?;
        app.inspect_engine(move |engine, _| -> Result<_, Error> {
            let (user, view) = command_view(engine, &context, input.conversation_id.as_deref())?;
            let commands = model_commands(engine, &user, &view)
                .iter()
                .map(|command| server_command_json(command, command.name))
                .collect::<Vec<_>>();
            Ok(Json(
                json!({"conversation_id":input.conversation_id,"commands":commands}),
            ))
        })
        .await
    })
    .await
    .map_err(Error::storage)?
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CommandInput {
    conversation_id: Option<String>,
    command: String,
}
#[path = "command_write.rs"]
mod command_write;
pub(super) async fn command(
    State(app): State<App>,
    headers: HeaderMap,
    Json(input): Json<CommandInput>,
) -> Result<Json<Value>, Error> {
    let key = super::api::idempotency_key(&headers)?;
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        command_write::execute(&app, headers, input, key)
            .await
            .map(Json)
    })
    .await
    .map_err(Error::storage)?
}

fn command_account(engine: &crate::engine::Engine, context: &Context) -> Result<String, Error> {
    let user = context.user(engine)?;
    context.permits(engine, "commands", crate::bots::auth::Scope::Global)?;
    context.permits(engine, "read", crate::bots::auth::Scope::Global)?;
    // Text commands can name targets other than the current conversation.
    if context.metadata(engine)?.conversations.is_some() {
        return Err(Error::new(
            Code::Forbidden,
            "Server commands require an account-wide conversation scope.",
        ));
    }
    Ok(user)
}
pub(super) async fn command_receipt(
    State(app): State<App>,
    headers: HeaderMap,
    Path(key): Path<String>,
) -> Result<Json<Value>, Error> {
    if !super::models::valid_id(&key) {
        return Err(Error::new(Code::InvalidRequest, "Invalid receipt key."));
    }
    let permit = app.io_permit()?;
    tokio::spawn(async move {
        let _permit = permit;
        let context = Context::authenticate_async(&app, &headers).await?;
        let store = app.inspect_engine({
            let context = context.clone();
            move |engine, _| -> Result<_, Error> {
                command_account(engine, &context)?;
                Ok(engine.command_receipts())
            }
        }).await?;
        let receipt = store.lookup(&context.account, &key).await?;
        store.health().await?;
        app.inspect_engine(move |engine, _| -> Result<_, Error> {
            command_account(engine, &context)?;
            if let Some((_, outcome)) = &receipt { outcome.authorize(engine, &context.user(engine)?)?; }
            Ok(Json(match receipt {
                None => json!({"state":"not_found"}),
                Some((_, outcome)) => json!({"state":if outcome.error.is_some(){"failed"}else{"succeeded"},"result":outcome.result,"error":outcome.error,"created":outcome.created,"expires":outcome.expires}),
            }))
        }).await
    }).await.map_err(Error::storage)?
}

fn phase<T>(
    engine: &mut crate::engine::Engine,
    context: &Context,
    input: &CommandInput,
    operation: impl FnOnce(
        &mut crate::engine::Engine,
        &str,
        &str,
        &str,
    ) -> Result<T, crate::engine::EngineError>,
) -> Result<T, Error> {
    let (user, view) = command_view(engine, context, input.conversation_id.as_deref())?;
    crate::limits::validate_input(&input.command)
        .map_err(|error| Error::new(Code::InvalidRequest, error))?;
    let parts: Vec<_> = input.command.split_whitespace().collect();
    let elevated = crate::engine::sudo_command(&input.command)
        .map_err(|e| Error::new(Code::InvalidRequest, e))?;
    let inner: Vec<_> = elevated
        .unwrap_or(&input.command)
        .split_whitespace()
        .collect();
    if input
        .command
        .chars()
        .any(|c| c.is_control() && !c.is_whitespace())
        || !parts.first().is_some_and(|name| supported_command(name))
        || !inner.first().is_some_and(|name| supported_command(name))
        || inner.starts_with(&["/new", "user"])
        || (inner.first() == Some(&"/user")
            && inner
                .get(1)
                .is_some_and(|v| ["new", "passwd", "reset"].contains(v)))
    {
        return Err(Error::new(
            Code::InvalidRequest,
            "Unsupported server command.",
        ));
    }
    engine
        .require_command(Some(&user), Some(&view), parts[0])
        .map_err(Error::from)?;
    engine
        .with_command_authority(Some(&user), Some(&view), elevated.is_some(), |engine| {
            operation(engine, &user, &view, elevated.unwrap_or(&input.command))
        })
        .map_err(Error::from)
}
