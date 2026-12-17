//! Worker-owned command catalogues. Transient, bounded, and tied to a live credential.
use super::{
    auth::Context,
    error::{Code, Error},
};
use crate::{
    engine::{Engine, authorization::Action},
    web::{App, Change},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Command {
    pub name: String,
    pub usage: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subcommands: Vec<Command>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub operator_only: bool,
}
const MAX_PUBLISHERS: usize = 128;
const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PUBLISHER_BYTES: usize = 256 * 1024;
const MAX_CATALOGUES: usize = 256;
const REQUEST_TTL: Duration = Duration::from_secs(60);

fn is_false(value: &bool) -> bool {
    !value
}
fn visible_commands(commands: &[Command], operator: bool) -> Vec<Command> {
    commands
        .iter()
        .filter(|command| operator || !command.operator_only)
        .map(|command| {
            let mut command = command.clone();
            command.subcommands = visible_commands(&command.subcommands, operator);
            command
        })
        .collect()
}
pub(crate) fn validate(commands: &[Command]) -> Result<(), Error> {
    if serde_json::to_vec(commands).map_err(Error::storage)?.len() > 32768 {
        return Err(Error::new(
            Code::InvalidRequest,
            "Command catalogue exceeds its limit.",
        ));
    }
    validate_level(commands, "", 0, &mut 0)
}
fn validate_level(
    commands: &[Command],
    parent: &str,
    depth: usize,
    count: &mut usize,
) -> Result<(), Error> {
    let mut names = BTreeSet::new();
    for command in commands {
        *count += 1;
        let name = if depth == 0 {
            command.name.strip_prefix('/').unwrap_or_default()
        } else {
            &command.name
        };
        let path = if depth == 0 {
            command.name.clone()
        } else {
            format!("{parent} {}", command.name)
        };
        if name.is_empty()
            || depth >= 3
            || *count > 64
            || name.len() > 32
            || !name
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'_' | b'-'))
            || !names.insert(&command.name)
            || command.usage.len() > 256
            || !(command.usage == path || command.usage.starts_with(&format!("{path} ")))
            || command.description.is_empty()
            || command.description.len() > 512
            || command
                .usage
                .chars()
                .chain(command.description.chars())
                .any(char::is_control)
        {
            return Err(Error::new(
                Code::InvalidRequest,
                "Invalid command name, usage or description.",
            ));
        }
        validate_level(&command.subcommands, &path, depth + 1, count)?;
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub(crate) enum Control {
    #[serde(rename = "commands_ready")]
    Ready,
    #[serde(rename = "commands_response")]
    Response { id: String, commands: Vec<Command> },
    #[serde(rename = "commands_changed")]
    Changed,
}

struct Publisher {
    session: String,
    context: Context,
    catalogues: BTreeMap<String, Vec<Command>>,
    bytes: usize,
    sizes: BTreeMap<String, usize>,
}
#[derive(Clone, Default)]
pub(crate) struct Hub(Arc<Mutex<BTreeMap<String, Publisher>>>);
pub(crate) struct Lease {
    hub: Hub,
    account: String,
    session: String,
    changes: tokio::sync::broadcast::Sender<Change>,
}
fn notify_catalogues(changes: &tokio::sync::broadcast::Sender<Change>, ids: BTreeSet<String>) {
    if !ids.is_empty() {
        let _ = changes.send(Change::BotCatalogues(Arc::new(ids)));
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        if let Ok(mut publishers) = self.hub.0.lock()
            && publishers
                .get(&self.account)
                .is_some_and(|p| p.session == self.session)
            && let Some(publisher) = publishers.remove(&self.account)
        {
            notify_catalogues(
                &self.changes,
                publisher
                    .catalogues
                    .into_iter()
                    .filter(|(_, commands)| !commands.is_empty())
                    .map(|(id, _)| id)
                    .collect(),
            );
        }
    }
}
impl Hub {
    fn register(
        &self,
        context: &Context,
        changes: &tokio::sync::broadcast::Sender<Change>,
    ) -> Result<Lease, Error> {
        let mut publishers = self.0.lock().map_err(Error::storage)?;
        if publishers.contains_key(&context.account) {
            return Err(Error::new(
                Code::RuntimeRejected,
                "A command runtime is already connected for this bot.",
            ));
        }
        if publishers.len() >= MAX_PUBLISHERS {
            return Err(Error::new(
                Code::Unavailable,
                "Command runtime capacity exceeded.",
            ));
        }
        let session = uuid::Uuid::new_v4().to_string();
        publishers.insert(
            context.account.clone(),
            Publisher {
                session: session.clone(),
                context: context.clone(),
                catalogues: BTreeMap::new(),
                bytes: 0,
                sizes: BTreeMap::new(),
            },
        );
        Ok(Lease {
            hub: self.clone(),
            account: context.account.clone(),
            session,
            changes: changes.clone(),
        })
    }
    fn clear(&self, lease: &Lease) -> Result<(), Error> {
        let mut publishers = self.0.lock().map_err(Error::storage)?;
        if let Some(publisher) = publishers
            .get_mut(&lease.account)
            .filter(|p| p.session == lease.session)
        {
            notify_catalogues(
                &lease.changes,
                publisher
                    .catalogues
                    .iter()
                    .filter(|(_, commands)| !commands.is_empty())
                    .map(|(id, _)| id.clone())
                    .collect(),
            );
            publisher.catalogues.clear();
            publisher.bytes = 0;
            publisher.sizes.clear();
        }
        Ok(())
    }
    fn retain(&self, lease: &Lease, ids: &BTreeSet<String>) -> Result<(), Error> {
        let mut publishers = self.0.lock().map_err(Error::storage)?;
        if let Some(publisher) = publishers
            .get_mut(&lease.account)
            .filter(|p| p.session == lease.session)
        {
            let removed: BTreeSet<String> = publisher
                .catalogues
                .iter()
                .filter(|(id, commands)| !ids.contains(*id) && !commands.is_empty())
                .map(|(id, _)| id.clone())
                .collect();
            publisher.catalogues.retain(|id, _| ids.contains(id));
            publisher.sizes.retain(|id, _| ids.contains(id));
            publisher.bytes = publisher.sizes.values().sum();
            notify_catalogues(&lease.changes, removed);
        }
        Ok(())
    }
    fn publish(&self, lease: &Lease, id: &str, commands: Vec<Command>) -> Result<(), Error> {
        let mut publishers = self.0.lock().map_err(Error::storage)?;
        let total: usize = publishers.values().map(|publisher| publisher.bytes).sum();
        let publisher = publishers
            .get_mut(&lease.account)
            .filter(|p| p.session == lease.session)
            .ok_or_else(|| Error::new(Code::Unavailable, "Command runtime disconnected."))?;
        let size = serde_json::to_vec(&commands).map_err(Error::storage)?.len();
        let old = publisher.sizes.get(id).copied().unwrap_or(0);
        let bytes = publisher.bytes - old + size;
        if bytes > MAX_PUBLISHER_BYTES
            || total - old + size > MAX_CACHE_BYTES
            || (!publisher.catalogues.contains_key(id)
                && publisher.catalogues.len() >= MAX_CATALOGUES)
        {
            return Err(Error::new(
                Code::Unavailable,
                "Command metadata capacity exceeded.",
            ));
        }
        let changed = match publisher.catalogues.get(id) {
            Some(previous) => previous != &commands,
            None => !commands.is_empty(),
        };
        publisher.catalogues.insert(id.into(), commands);
        publisher.sizes.insert(id.into(), size);
        publisher.bytes = bytes;
        if changed {
            let _ = lease.changes.send(Change::BotCommands(id.into()));
        }
        Ok(())
    }
    pub(crate) fn has_any(&self) -> bool {
        self.0
            .lock()
            .map(|publishers| {
                publishers.values().any(|publisher| {
                    publisher
                        .catalogues
                        .values()
                        .any(|commands| !commands.is_empty())
                })
            })
            .unwrap_or(true)
    }
    pub(crate) fn active_conversations(
        &self,
    ) -> Result<BTreeSet<String>, crate::engine::EngineError> {
        let publishers = self.0.lock().map_err(|_| {
            crate::engine::EngineError::Unavailable("Command registry unavailable.".into())
        })?;
        let mut ids = BTreeSet::new();
        for publisher in publishers.values() {
            for (id, commands) in &publisher.catalogues {
                if !commands.is_empty() {
                    ids.insert(id.clone());
                }
            }
        }
        Ok(ids)
    }
    pub(crate) fn has_visible(
        &self,
        engine: &Engine,
        user: &str,
    ) -> Result<bool, crate::engine::EngineError> {
        let ids = self.active_conversations()?;
        for id in ids {
            if matches!(self.visible(engine, user, &id), Ok(bots) if !bots.is_empty()) {
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub(crate) fn visible(
        &self,
        engine: &Engine,
        user: &str,
        conversation: &str,
    ) -> Result<Vec<serde_json::Value>, crate::engine::EngineError> {
        use crate::engine::EngineError;
        let peers = engine
            .bot_command_peers(user, conversation)
            .map_err(|error| match error {
                EngineError::NotFound(_) | EngineError::Forbidden(_) => {
                    EngineError::Forbidden("Conversation not found or access denied.".into())
                }
                error => error,
            })?;
        let publishers = self
            .0
            .lock()
            .map_err(|_| EngineError::Unavailable("Command registry unavailable.".into()))?;
        let mut bots = Vec::new();
        for (account, username) in peers {
            let Some(publisher) = publishers.get(&account) else {
                continue;
            };
            if publisher
                .context
                .permits(
                    engine,
                    "read",
                    crate::bots::auth::Scope::Conversation(conversation),
                )
                .is_err()
                || publisher
                    .context
                    .permits(
                        engine,
                        "send",
                        crate::bots::auth::Scope::Conversation(conversation),
                    )
                    .is_err()
            {
                continue;
            }
            if let Some(commands) = publisher.catalogues.get(conversation) {
                let commands = visible_commands(commands, engine.bot_operator(user, &account));
                if !commands.is_empty() {
                    bots.push(serde_json::json!({"account_id":account,"username":username,"commands":commands}));
                }
            }
        }
        Ok(bots)
    }
}
#[derive(Clone, Default)]
pub(crate) struct Runtime {
    lease: Option<Arc<Lease>>,
    pending: BTreeMap<String, (String, Instant)>,
    queue: VecDeque<String>,
    attempts: BTreeMap<String, u8>,
    discovered: BTreeSet<String>,
}
impl Runtime {
    pub(crate) async fn apply(
        &mut self,
        app: &App,
        context: &Context,
        control: Option<Control>,
    ) -> Result<Option<String>, Error> {
        let app = app.clone();
        let context = context.clone();
        context.verify_async(&app).await?;
        // Keep the live lease on self until inspection succeeds, including when
        // the inspection future fails or is cancelled before its closure runs.
        let mut runtime = self.clone();
        let state = app.clone();
        let (runtime, result) = app
            .inspect_engine(move |engine, _| -> Result<_, Error> {
                let result = match control {
                    Some(control) => runtime.control_state(&state, engine, &context, control),
                    None => runtime
                        .refresh_state(&state, engine, &context)
                        .map(|()| None),
                };
                Ok((runtime, result))
            })
            .await?;
        *self = runtime;
        result
    }
    pub(crate) fn expected(&self, control: &Control) -> bool {
        matches!(control, Control::Response { id, .. } if self.pending.contains_key(id))
    }
    pub(crate) fn active(&self) -> bool {
        self.lease.is_some()
    }
    #[cfg(test)]
    pub(crate) fn refresh(&mut self, app: &App, context: &Context) -> Result<(), Error> {
        let engine = app.engine_read().map_err(Error::storage)?;
        self.refresh_state(app, &engine, context)
    }
    fn refresh_state(
        &mut self,
        app: &App,
        engine: &crate::engine::Engine,
        context: &Context,
    ) -> Result<(), Error> {
        let Some(lease) = &self.lease else {
            return Ok(());
        };
        let user = context.user(engine)?;
        let ids: BTreeSet<_> = engine
            .bot_index
            .conversations
            .keys()
            .filter(|id| {
                context
                    .permits(engine, "read", crate::bots::auth::Scope::Conversation(id))
                    .is_ok()
                    && context
                        .permits(engine, "send", crate::bots::auth::Scope::Conversation(id))
                        .is_ok()
                    && engine.bot_target(&user, id, Action::Read).is_ok()
                    && engine.bot_target(&user, id, Action::Send).is_ok()
            })
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(MAX_CATALOGUES)
            .collect();
        app.bot_runtimes.commands.retain(lease, &ids)?;
        self.pending.retain(|_, (id, _)| ids.contains(id));
        self.queue.retain(|id| ids.contains(id));
        self.attempts.retain(|id, _| ids.contains(id));
        self.discovered.retain(|id| ids.contains(id));
        for id in ids {
            if !self.discovered.contains(&id)
                && !self.pending.values().any(|(pending, _)| pending == &id)
                && !self.queue.contains(&id)
            {
                self.attempts.remove(&id);
                self.queue.push_back(id);
            }
        }
        Ok(())
    }
    pub(crate) fn next(&mut self) -> Option<serde_json::Value> {
        self.pending.retain(|_, (id, at)| {
            if at.elapsed() < REQUEST_TTL {
                return true;
            }
            if self.attempts.get(id).copied().unwrap_or(0) < 3 && !self.queue.contains(id) {
                self.queue.push_back(id.clone());
            }
            false
        });
        if self.pending.len() >= 8 {
            return None;
        }
        let conversation = self.queue.pop_front()?;
        let id = uuid::Uuid::new_v4().to_string();
        *self.attempts.entry(conversation.clone()).or_default() += 1;
        self.pending
            .insert(id.clone(), (conversation.clone(), Instant::now()));
        Some(serde_json::json!({"kind":"commands_request","id":id,"conversation_id":conversation}))
    }
    #[cfg(test)]
    pub(crate) fn control(
        &mut self,
        app: &App,
        context: &Context,
        control: Control,
    ) -> Result<Option<String>, Error> {
        let engine = app.engine_read().map_err(Error::storage)?;
        self.control_state(app, &engine, context, control)
    }
    fn control_state(
        &mut self,
        app: &App,
        engine: &crate::engine::Engine,
        context: &Context,
        control: Control,
    ) -> Result<Option<String>, Error> {
        match control {
            Control::Ready => {
                context.permits(engine, "read", crate::bots::auth::Scope::Global)?;
                if self.lease.is_none() {
                    self.lease = Some(Arc::new(
                        app.bot_runtimes.commands.register(context, &app.changes)?,
                    ));
                    self.refresh_state(app, engine, context)?;
                }
                Ok(None)
            }
            Control::Changed => {
                if !self.active() {
                    return Err(Error::new(
                        Code::InvalidRequest,
                        "Register commands_ready first.",
                    ));
                }
                if let Some(lease) = &self.lease {
                    app.bot_runtimes.commands.clear(lease)?;
                }
                self.pending.clear();
                self.queue.clear();
                self.attempts.clear();
                self.discovered.clear();
                self.refresh_state(app, engine, context)?;
                Ok(None)
            }
            Control::Response { id, commands } => {
                let (conversation, at) = self
                    .pending
                    .get(&id)
                    .cloned()
                    .ok_or_else(|| Error::new(Code::NotFound, "Unknown command request."))?;
                if at.elapsed() >= REQUEST_TTL {
                    return Err(Error::new(Code::NotFound, "Command request expired."));
                }
                validate(&commands)?;
                let user = context.user(engine)?;
                context.permits(
                    engine,
                    "read",
                    crate::bots::auth::Scope::Conversation(&conversation),
                )?;
                context.permits(
                    engine,
                    "send",
                    crate::bots::auth::Scope::Conversation(&conversation),
                )?;
                engine.bot_target(&user, &conversation, Action::Read)?;
                engine.bot_target(&user, &conversation, Action::Send)?;
                let lease = self.lease.as_ref().ok_or_else(|| {
                    Error::new(Code::Unavailable, "Command runtime disconnected.")
                })?;
                app.bot_runtimes
                    .commands
                    .publish(lease, &conversation, commands)?;
                self.pending.remove(&id);
                self.discovered.insert(conversation);
                Ok(Some(id))
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[test]
    fn socket_lifetime_cache_notifications_and_limits_are_atomic() {
        use axum::http::{HeaderMap, header};
        let mut engine = Engine::open(std::path::Path::new(":memory:")).unwrap();
        engine.execute(None, None, "/room new support").unwrap();
        engine
            .execute(None, Some("support"), "/bot new helper")
            .unwrap();
        engine
            .provision("viewer", "hash".into(), true, false)
            .unwrap();
        engine
            .execute(None, None, "/room add viewer #support")
            .unwrap();
        let issuer = engine
            .execute(None, None, "/bot token new helper issuer")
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
        let issuer = Context::from_headers(&engine, &headers).unwrap();
        let id = engine.data.rooms["support"].id.clone();
        let worker = engine
            .issue_bot_credential(
                &issuer,
                super::super::models::CredentialInput {
                    label: "worker".into(),
                    expires: super::super::now() + 600,
                    conversations: Some([id.clone()].into()),
                    operations: ["read".into(), "send".into()].into(),
                    replace: None,
                },
            )
            .unwrap();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {}", worker["token"].as_str().unwrap())
                .parse()
                .unwrap(),
        );
        let context = Context::from_headers(&engine, &headers).unwrap();
        let hub = Hub::default();
        let (changes, _) = tokio::sync::broadcast::channel(16);
        let lease = hub.register(&context, &changes).unwrap();
        let commands = vec![Command {
            name: "/ping".into(),
            usage: "/ping".into(),
            description: "Ping".into(),
            subcommands: vec![],
            operator_only: false,
        }];
        let mut notifications = changes.subscribe();
        hub.publish(&lease, &id, vec![]).unwrap();
        assert!(
            notifications.try_recv().is_err(),
            "publishing an empty catalogue for the first time must not notify browsers"
        );
        hub.publish(&lease, &id, commands.clone()).unwrap();
        assert_eq!(hub.visible(&engine, "viewer", &id).unwrap().len(), 1);
        assert!(matches!(
            notifications.try_recv(),
            Ok(Change::BotCommands(changed)) if changed == id
        ));
        hub.publish(&lease, &id, commands.clone()).unwrap();
        assert!(
            notifications.try_recv().is_err(),
            "re-publishing unchanged commands must not notify browsers"
        );
        let mut runtime = Runtime {
            discovered: [id.clone()].into(),
            ..Default::default()
        };
        assert!(
            runtime.next().is_none(),
            "published catalogues stay cached for the socket lifetime without expiry churn"
        );
        // Count and byte limits reject replacements without damaging cached data.
        {
            let mut publishers = hub.0.lock().unwrap();
            let publisher = publishers.get_mut(&context.account).unwrap();
            for n in 1..MAX_CATALOGUES {
                publisher.catalogues.insert(format!("room-{n}"), vec![]);
            }
        }
        assert!(hub.publish(&lease, "overflow", commands.clone()).is_err());
        let before = hub.0.lock().unwrap()[&context.account].bytes;
        assert!(
            hub.publish(
                &lease,
                &id,
                vec![Command {
                    description: "x".repeat(MAX_PUBLISHER_BYTES),
                    ..commands[0].clone()
                }],
            )
            .is_err()
        );
        assert_eq!(hub.0.lock().unwrap()[&context.account].bytes, before);
        assert_eq!(hub.visible(&engine, "viewer", &id).unwrap().len(), 1);
        let retained: BTreeSet<String> = hub.0.lock().unwrap()[&context.account]
            .catalogues
            .keys()
            .cloned()
            .collect();
        hub.retain(&lease, &retained).unwrap();
        assert!(
            notifications.try_recv().is_err(),
            "retaining unchanged conversations must not broadcast"
        );
        hub.retain(&lease, &BTreeSet::new()).unwrap();
        assert!(
            matches!(notifications.try_recv(), Ok(Change::BotCatalogues(ids)) if ids.len() == 1 && ids.contains(&id)),
            "only removed non-empty conversations are broadcast"
        );
        assert!(
            notifications.try_recv().is_err(),
            "one event covers the removed publisher conversations"
        );
        assert_eq!(hub.0.lock().unwrap()[&context.account].bytes, 0);
    }
    #[test]
    fn pending_queries_are_bounded_and_expiry_allows_other_conversations() {
        let mut runtime = Runtime {
            queue: (0..10).map(|n| format!("conversation-{n}")).collect(),
            ..Default::default()
        };
        for _ in 0..8 {
            assert!(runtime.next().is_some());
        }
        assert!(runtime.next().is_none());
        for (_, at) in runtime.pending.values_mut() {
            *at = Instant::now() - Duration::from_secs(61);
        }
        assert!(runtime.next().is_some());
        assert_eq!(runtime.pending.len(), 1);
    }
}
