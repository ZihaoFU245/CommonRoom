use std::sync::{Arc, RwLock};

use serde_json::Value;
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use super::session::{SavedSession, SessionFile};
use super::types::{Account, Command, Conversation, Permissions, Snapshot, unix_seconds};
use crate::error::{Error, Result};

pub(crate) struct Browser {
    pub account: String,
    pub revoked: CancellationToken,
    pub file: SessionFile,
    pub saved: Mutex<SavedSession>,
    pub expires: watch::Sender<u64>,
    pub snapshot: RwLock<Option<Arc<Snapshot>>>,
    pub actions: RwLock<Option<mpsc::Sender<Action>>>,
    pub action_lock: Mutex<()>,
}

pub(crate) struct Action {
    pub body: Value,
    pub reply: oneshot::Sender<Result<String>>,
}

impl Browser {
    pub fn new(file: SessionFile, saved: SavedSession) -> Self {
        Self {
            account: saved.account_id.clone(),
            revoked: CancellationToken::new(),
            file,
            expires: watch::Sender::new(saved.expires),
            saved: Mutex::new(saved),
            snapshot: RwLock::new(None),
            actions: RwLock::new(None),
            action_lock: Mutex::new(()),
        }
    }

    pub fn require_session(&self) -> Result<()> {
        if self.revoked.is_cancelled() || *self.expires.borrow() <= unix_seconds() {
            return Err(Error::Authentication);
        }
        Ok(())
    }

    pub fn project(&self, snapshot: &mut Snapshot) -> Result<()> {
        if snapshot.username.is_empty()
            || snapshot
                .account_access
                .as_ref()
                .map(|account| account.id.as_str())
                != Some(self.account.as_str())
        {
            self.revoked.cancel();
            return Err(Error::Authentication);
        }
        snapshot.account = Account {
            id: self.account.clone(),
            username: snapshot.username.clone(),
        };
        snapshot.conversations = snapshot
            .rooms
            .iter()
            .map(|room| Conversation {
                id: room.id.clone(),
                view: room.name.clone(),
                permissions: permissions(&room.permissions),
                unread: snapshot.unread.get(&room.name).cloned(),
                members: room.members.clone(),
                shared_private: room.name.starts_with("@private:"),
                ..Conversation::default()
            })
            .chain(
                snapshot
                    .private_access
                    .iter()
                    .map(|(view, access)| Conversation {
                        id: access.id.clone(),
                        view: view.clone(),
                        unread: snapshot.unread.get(view).cloned(),
                        permissions: permissions(&access.permissions),
                        ..Conversation::default()
                    }),
            )
            .collect();
        Ok(())
    }

    pub fn view(&self, id: &str) -> Result<String> {
        self.require_session()?;
        self.snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .and_then(|snapshot| snapshot.conversation(id))
            .map(|conversation| conversation.view.clone())
            .ok_or_else(|| Error::permission("conversation is outside the current account view"))
    }

    pub fn commands(&self, id: Option<&str>) -> Result<Vec<Command>> {
        self.require_session()?;
        let cache = self
            .snapshot
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let snapshot = cache
            .as_ref()
            .ok_or_else(|| Error::unavailable("account view unavailable"))?;
        match id {
            None => Ok(snapshot.commands.clone()),
            Some(id) => snapshot
                .room(id)
                .map(|room| &room.commands)
                .or_else(|| {
                    snapshot
                        .private_access
                        .values()
                        .find(|access| access.id == id)
                        .map(|access| &access.commands)
                })
                .cloned()
                .ok_or_else(|| {
                    Error::permission("conversation is outside the current account view")
                }),
        }
    }

    pub async fn submit(&self, mut body: Value, id: Option<&str>) -> Result<String> {
        let _action = self.action_lock.lock().await;
        self.require_session()?;
        body["room"] = serde_json::to_value(id.map(|id| self.view(id)).transpose()?)?;
        let sender = self
            .actions
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| Error::unavailable("event session is reconnecting"))?;
        let (reply, receiver) = oneshot::channel();
        sender
            .try_send(Action { body, reply })
            .map_err(|_| Error::unavailable("event session is reconnecting"))?;
        receiver
            .await
            .map_err(|_| Error::unavailable("event session closed before submitting the action"))?
    }
}

fn permissions(grants: &[String]) -> Permissions {
    let has = |grant| grants.iter().any(|entry| entry == grant);
    let send = has("w:message.create");
    Permissions {
        send,
        reply: send,
        react: has("w:message.react"),
    }
}
