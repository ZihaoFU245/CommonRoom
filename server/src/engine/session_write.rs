//! Native session changes and bounded authentication events.
use super::*;

const REMEMBERED_SESSION_SECONDS: u32 = 400 * 24 * 60 * 60;
const COOKIE_RENEW_INTERVAL: u64 = 24 * 60 * 60;
const SESSION_ACTIVITY_INTERVAL: u64 = 60 * 60;

pub(crate) fn browser_session_id_from_digest(digest: &str) -> String {
    session_digest(&format!("browser-device:{digest}"))
}

pub(crate) fn browser_session_id(token: &str) -> String {
    browser_session_id_from_digest(&session_digest(token))
}

#[derive(serde::Serialize)]
pub(crate) struct SignedInDevice {
    id: String,
    label: String,
    last_active_at: Option<u64>,
    current: bool,
}

pub(crate) struct SessionRefresh {
    pub(crate) expires: u64,
    pub(crate) offline_expires: u64,
    pub(crate) cookie_age: u32,
    pub(crate) keep_logged_in: bool,
    pub(crate) write: Option<SessionWrite>,
}

#[derive(Clone)]
pub(crate) struct AuthStore {
    database: database::Handle,
}
impl AuthStore {
    pub(crate) async fn health(&self) -> Result<(), EngineError> {
        self.database.ensure_available_async().await?;
        Ok(())
    }
    pub(crate) async fn record(&self, event: AuthEvent) -> Result<(), EngineError> {
        self.database
            .save_metadata(&database::MetadataWrite {
                operations: vec![database::MetadataOp::AuthEvent(&event)],
            })
            .await?;
        Ok(())
    }
}
pub(crate) struct SessionWrite {
    store: AuthStore,
    before: BTreeMap<String, Session>,
    after: BTreeMap<String, Session>,
    event: Option<AuthEvent>,
    at: u64,
    revocations: Option<(VecDeque<(String, u64)>, String)>,
}
pub(crate) struct CommittedSessions(SessionWrite);

impl SessionWrite {
    pub(crate) async fn save(self) -> Result<CommittedSessions, EngineError> {
        let mut batch =
            storage::session_write(&self.before, &self.after, self.at, self.event.as_ref())?;
        if let Some((_, json)) = &self.revocations {
            batch
                .operations
                .push(database::MetadataOp::State { json: json.clone() });
        }
        self.store.database.save_metadata(&batch).await?;
        drop(batch);
        Ok(CommittedSessions(self))
    }
}
impl Engine {
    pub(crate) fn prepare_session_refresh(
        &self,
        token: &str,
        choice: Option<bool>,
        device: Option<String>,
        offline_lease_seconds: u64,
    ) -> Option<SessionRefresh> {
        let at = now();
        let current = self.browser_session(token)?;
        let keep_logged_in = choice.unwrap_or(current.keep_logged_in);
        let mut session = current.clone();
        session.keep_logged_in = keep_logged_in;
        let renewed_expiry = at + u64::from(REMEMBERED_SESSION_SECONDS);
        if keep_logged_in && current.expires <= renewed_expiry - COOKIE_RENEW_INTERVAL {
            session.expires = renewed_expiry;
        } else if current.keep_logged_in && !keep_logged_in {
            session.expires = current.expires.min(at + u64::from(BROWSER_SESSION_SECONDS));
        }
        if current
            .last_active_at
            .is_none_or(|last| at.saturating_sub(last) >= SESSION_ACTIVITY_INTERVAL)
        {
            session.last_active_at = Some(at);
        }
        if session.device.is_none() {
            session.device = device;
        }
        let expires = session.expires;
        let offline_expires = session.offline_expires(at, offline_lease_seconds);
        let cookie_age = u32::try_from(expires.checked_sub(at)?).ok()?;
        let write = if &session == current {
            None
        } else {
            let mut after = self.data.sessions.clone();
            after.insert(session_digest(token), session);
            Some(SessionWrite {
                store: self.auth_store(),
                before: self.data.sessions.clone(),
                after,
                event: None,
                at,
                revocations: None,
            })
        };
        Some(SessionRefresh {
            expires,
            offline_expires,
            cookie_age,
            keep_logged_in,
            write,
        })
    }

    pub(crate) fn signed_in_devices(&self, user: &str, token: &str) -> Vec<SignedInDevice> {
        let current = session_digest(token);
        let at = now();
        let mut devices: Vec<_> = self
            .data
            .sessions
            .iter()
            .filter(|(_, session)| session.username == user && session.expires > at)
            .map(|(digest, session)| SignedInDevice {
                id: browser_session_id_from_digest(digest),
                label: session.device.clone().unwrap_or_else(|| "Browser".into()),
                last_active_at: session.last_active_at,
                current: *digest == current,
            })
            .collect();
        devices.sort_by_key(|device| std::cmp::Reverse((device.current, device.last_active_at)));
        devices
    }

    pub(crate) fn prepare_device_logout(
        &self,
        user: &str,
        current_token: &str,
        id: &str,
        event: AuthEvent,
    ) -> Result<Option<SessionWrite>, EngineError> {
        let Some((digest, session)) = self.data.sessions.iter().find(|(digest, session)| {
            session.username == user && browser_session_id_from_digest(digest) == id
        }) else {
            return Ok(None);
        };
        if *digest == session_digest(current_token) {
            return Err(EngineError::Conflict(
                "Use Sign out for this device.".into(),
            ));
        }
        let mut pending = self.prepare_logout_digest(digest, event).1;
        if let Some(write) = &mut pending
            && session.expires > write.at
        {
            let mut revoked = self.data.revoked_devices.clone();
            revoked.retain(|(_, expires)| *expires > write.at);
            while revoked.len() >= 1024 {
                revoked.pop_front();
            }
            revoked.push_back((digest.clone(), session.expires));
            let json = storage::state_json_with_revocations(&self.data, &revoked)?;
            write.revocations = Some((revoked, json));
        }
        Ok(pending)
    }

    pub(crate) fn remotely_revoked_device(&self, token: &str) -> bool {
        let digest = session_digest(token);
        let at = now();
        self.data
            .revoked_devices
            .iter()
            .any(|(key, until)| *key == digest && *until > at)
    }

    pub(crate) fn prepare_push_subscription(
        &self,
        digest: &str,
        subscription: Option<crate::push::Subscription>,
        expected: Option<&crate::push::Subscription>,
    ) -> Option<SessionWrite> {
        let current = self.data.sessions.get(digest)?;
        if current.expires <= now() || !self.active(&current.username) {
            return None;
        }
        if expected.is_some_and(|value| current.push.as_ref() != Some(value))
            || current.push == subscription
        {
            return None;
        }
        let mut after = self.data.sessions.clone();
        if let Some(subscription) = &subscription {
            // A browser subscription can only belong to one session on this deployment.
            for session in after.values_mut() {
                if session
                    .push
                    .as_ref()
                    .is_some_and(|other| other.endpoint == subscription.endpoint)
                {
                    session.push = None;
                }
            }
        }
        after.get_mut(digest)?.push = subscription;
        Some(SessionWrite {
            store: self.auth_store(),
            before: self.data.sessions.clone(),
            after,
            at: now(),
            event: None,
            revocations: None,
        })
    }

    pub(crate) fn auth_store(&self) -> AuthStore {
        AuthStore {
            database: self.store.db.clone(),
        }
    }
    pub(crate) fn prepare_login(
        &self,
        token: String,
        user: &str,
        expected: &str,
        old: Option<&str>,
        event: AuthEvent,
        device: Option<String>,
    ) -> Result<SessionWrite, EngineError> {
        let digest = session_digest(&token);
        let mut after = self.login_sessions(token, user, expected, old)?;
        let session = after.get_mut(&digest).ok_or("New session unavailable.")?;
        session.device = device;
        session.last_active_at = Some(event.at);
        Ok(SessionWrite {
            store: self.auth_store(),
            before: self.data.sessions.clone(),
            after,
            at: now(),
            event: Some(event),
            revocations: None,
        })
    }
    pub(crate) fn prepare_logout(
        &self,
        token: &str,
        event: AuthEvent,
    ) -> (Option<String>, Option<SessionWrite>) {
        let key = session_digest(token);
        self.prepare_logout_digest(&key, event)
    }
    fn prepare_logout_digest(
        &self,
        key: &str,
        mut event: AuthEvent,
    ) -> (Option<String>, Option<SessionWrite>) {
        // An expired but recognized cookie still identifies the session being
        // deleted; do not silently omit its logout from the audit trail.
        let Some(session) = self.data.sessions.get(key) else {
            return (None, None);
        };
        let user = session.username.clone();
        event.username = Some(user.clone());
        let mut after = self.data.sessions.clone();
        after.remove(key);
        let event = Some(event);
        (
            Some(user),
            Some(SessionWrite {
                store: self.auth_store(),
                before: self.data.sessions.clone(),
                after,
                event,
                at: now(),
                revocations: None,
            }),
        )
    }
    pub(crate) fn publish_sessions(
        &mut self,
        committed: CommittedSessions,
    ) -> Result<(), EngineError> {
        let pending = committed.0;
        if self.data.sessions != pending.before {
            self.recovery_failed = true;
            return Err(EngineError::Unavailable(
                "Committed session state changed; recovery required, retry shortly.".into(),
            ));
        }
        self.data.sessions = pending.after;
        self.refresh_push_sessions();
        if let Some((revoked, _)) = pending.revocations {
            self.data.revoked_devices = revoked;
        }
        self.revision = self.revision.wrapping_add(1);
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn expired_recognized_logout_is_removed_and_audited_once() {
        let mut engine = super::super::tests::engine();
        engine
            .login("expired".into(), "alice", "test-hash", None)
            .unwrap();
        engine
            .data
            .sessions
            .get_mut(&session_digest("expired"))
            .unwrap()
            .expires = now() - 1;
        let (user, pending) =
            engine.prepare_logout("expired", AuthEvent::new(None, None, AuthOutcome::Logout));
        assert_eq!(user.as_deref(), Some("alice"));
        let pending = pending.unwrap().save().await.unwrap();
        engine.publish_sessions(pending).unwrap();
        assert!(
            !engine
                .data
                .sessions
                .contains_key(&session_digest("expired"))
        );
        let events: u64 = engine
            .store
            .db
            .lock()
            .unwrap()
            .query_row(
                "SELECT count(*) FROM auth_events WHERE username='alice' AND outcome='logout'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(events, 1);
        assert!(
            engine
                .prepare_logout("expired", AuthEvent::new(None, None, AuthOutcome::Logout))
                .1
                .is_none()
        );
    }
}
