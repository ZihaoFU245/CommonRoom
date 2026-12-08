//! Routes transient interrupt signals to the socket that advertised an active run.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

type Runs = Arc<Mutex<HashMap<(String, String), Run>>>;

#[derive(Clone, Default)]
pub(crate) struct Hub(Runs);

struct Run {
    socket: uuid::Uuid,
    id: String,
    expires: u64,
    sender: mpsc::Sender<Signal>,
}

pub(super) struct Worker {
    hub: Hub,
    account: String,
    socket: uuid::Uuid,
    sender: mpsc::Sender<Signal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub account_id: String,
    pub conversation_id: String,
    pub run_id: String,
}

#[derive(Serialize)]
pub(super) struct Signal {
    kind: &'static str,
    pub conversation_id: String,
    run_id: String,
    requester: Requester,
}

#[derive(Serialize)]
struct Requester {
    account_id: String,
    username: String,
}

impl Hub {
    pub(super) fn worker(&self, account: String) -> (Worker, mpsc::Receiver<Signal>) {
        let (sender, receiver) = mpsc::channel(16);
        (
            Worker {
                hub: self.clone(),
                account,
                socket: uuid::Uuid::new_v4(),
                sender,
            },
            receiver,
        )
    }

    pub(crate) fn request(
        &self,
        request: Request,
        requester_id: String,
        username: String,
    ) -> Result<(), super::error::Error> {
        use super::error::{Code, Error};
        let runs = self.0.lock().map_err(Error::storage)?;
        let run = runs
            .get(&(request.account_id, request.conversation_id.clone()))
            .filter(|run| run.id == request.run_id && run.expires > super::now())
            .ok_or_else(|| Error::new(Code::Conflict, "This bot run is no longer active."))?;
        run.sender
            .try_send(Signal {
                kind: "interrupt",
                conversation_id: request.conversation_id,
                run_id: request.run_id,
                requester: Requester {
                    account_id: requester_id,
                    username,
                },
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => {
                    Error::new(Code::RateLimited, "The worker's interrupt queue is busy.")
                }
                mpsc::error::TrySendError::Closed(_) => {
                    Error::new(Code::Conflict, "This bot run is no longer active.")
                }
            })
    }
}

impl Worker {
    /// Returns false for an idle update from a superseded run.
    pub(super) fn activity(
        &self,
        conversation: &str,
        run_id: Option<&str>,
        working: bool,
        expires: u64,
    ) -> Result<bool, super::error::Error> {
        use super::error::{Code, Error};
        let mut runs = self.hub.0.lock().map_err(Error::storage)?;
        let key = (self.account.clone(), conversation.to_owned());
        if working {
            if let Some(id) = run_id {
                if runs.len() >= 4096 && !runs.contains_key(&key) {
                    let now = super::now();
                    runs.retain(|_, run| run.expires > now);
                    if runs.len() >= 4096 {
                        return Err(Error::new(
                            Code::RateLimited,
                            "Too many interruptible bot runs.",
                        ));
                    }
                }
                runs.insert(
                    key,
                    Run {
                        socket: self.socket,
                        id: id.into(),
                        expires,
                        sender: self.sender.clone(),
                    },
                );
            } else {
                runs.remove(&key);
            }
            return Ok(true);
        }
        match runs.get(&key) {
            Some(run) if run.socket == self.socket && Some(run.id.as_str()) == run_id => {
                runs.remove(&key);
                Ok(true)
            }
            None => Ok(run_id.is_none()),
            Some(_) => Ok(false),
        }
    }

    pub(super) fn current(&self, signal: &Signal) -> bool {
        self.hub.0.lock().is_ok_and(|runs| {
            runs.get(&(self.account.clone(), signal.conversation_id.clone()))
                .is_some_and(|run| {
                    run.socket == self.socket
                        && run.id == signal.run_id
                        && run.expires > super::now()
                })
        })
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if let Ok(mut runs) = self.hub.0.lock() {
            runs.retain(|_, run| run.socket != self.socket);
        }
    }
}

pub(crate) async fn request(
    axum::extract::State(app): axum::extract::State<crate::web::App>,
    headers: axum::http::HeaderMap,
    axum::Json(input): axum::Json<Request>,
) -> Result<axum::Json<serde_json::Value>, crate::web::ApiError> {
    use crate::{engine::authorization::Action, web};
    use axum::http::StatusCode;

    web::security::check_origin(&app, &headers)?;
    if [&input.account_id, &input.conversation_id, &input.run_id]
        .into_iter()
        .any(|id| !super::models::valid_id(id))
    {
        return Err(web::error(
            StatusCode::BAD_REQUEST,
            "Invalid interrupt target.",
        ));
    }
    let identity = web::auth::authenticated_identity(&app, &headers).await?;
    let hub = app.bot_runtimes.interrupts.clone();
    app.inspect_engine(move |engine, _| -> Result<_, web::ApiError> {
        identity.verify(engine)?;
        for action in [Action::Read, Action::Send] {
            engine.bot_target(&identity.user, &input.conversation_id, action)?;
        }
        hub.request(input, identity.account, identity.user)?;
        Ok(axum::Json(serde_json::json!({"ok":true})))
    })
    .await
}
