use super::{
    authorization::{Action, Scope},
    *,
};
use crate::push::{Event, Subscription};
use std::sync::atomic::Ordering::Relaxed;

enum NotificationSkip {
    Muted,
    Ineligible,
}

impl Engine {
    pub(crate) fn push_subscription(&self, digest: &str) -> Option<&Subscription> {
        self.data
            .sessions
            .get(digest)
            .and_then(|session| session.push.as_ref())
    }

    pub(super) fn indexed_push_sessions(data: &Data) -> BTreeMap<String, Vec<String>> {
        let mut accounts = BTreeMap::<String, Vec<String>>::new();
        for (digest, session) in &data.sessions {
            if session.push.is_some() {
                accounts
                    .entry(session.username.clone())
                    .or_default()
                    .push(digest.clone());
            }
        }
        accounts
    }

    pub(super) fn refresh_push_sessions(&mut self) {
        self.push_sessions_by_account = Self::indexed_push_sessions(&self.data);
    }

    pub(crate) fn push_sessions(&self, event: &Event) -> Vec<String> {
        let Some(runtime) = &self.push else {
            return Vec::new();
        };
        let Some(target) = self.bot_index.conversations.get(&event.conversation) else {
            return Vec::new();
        };
        let at = now();
        let candidates: Box<dyn Iterator<Item = &String>> = if event.private {
            let Some(peer) = target.strip_prefix("@private:").and_then(|key| {
                self.bot_index
                    .accounts
                    .get(&event.author)
                    .and_then(|author| helpers::private_peer(key, author))
            }) else {
                return Vec::new();
            };
            Box::new(
                self.push_sessions_by_account
                    .get(peer)
                    .into_iter()
                    .flatten(),
            )
        } else {
            Box::new(self.push_sessions_by_account.values().flatten())
        };
        candidates
            .filter(|digest| {
                self.data
                    .sessions
                    .get(*digest)
                    .is_some_and(|session| session.expires > at)
            })
            .filter(|digest| {
                let connected = runtime.connected(digest);
                if connected {
                    runtime.metrics.recipients.connected.fetch_add(1, Relaxed);
                }
                !connected
            })
            .cloned()
            .collect()
    }

    pub(crate) fn push_delivery(
        &self,
        digest: &str,
        event: &Event,
    ) -> Option<(Subscription, String)> {
        let runtime = self.push.as_ref()?;
        let metrics = &runtime.metrics.recipients;
        if runtime.connected(digest) {
            metrics.connected.fetch_add(1, Relaxed);
            return None;
        }
        if event.expired() {
            metrics.expired.fetch_add(1, Relaxed);
            return None;
        }
        let Some((session, subscription)) = self
            .data
            .sessions
            .get(digest)
            .filter(|session| session.expires > now())
            .and_then(|session| {
                session
                    .push
                    .as_ref()
                    .map(|subscription| (session, subscription))
            })
        else {
            metrics.session_unavailable.fetch_add(1, Relaxed);
            return None;
        };
        match self.notification_decision(&session.username, event) {
            Ok(view) => Some((subscription.clone(), view)),
            Err(reason) => {
                let counter = match reason {
                    NotificationSkip::Muted => &metrics.muted,
                    NotificationSkip::Ineligible => &metrics.ineligible,
                };
                counter.fetch_add(1, Relaxed);
                None
            }
        }
    }

    pub(crate) fn notification_view(&self, user: &str, event: &Event) -> Option<String> {
        self.notification_decision(user, event).ok()
    }

    fn notification_decision(&self, user: &str, event: &Event) -> Result<String, NotificationSkip> {
        use NotificationSkip::{Ineligible, Muted};

        let account = self.data.users.get(user).ok_or(Ineligible)?;
        if account.disabled || account.id == event.author || event.expired() {
            return Err(Ineligible);
        }
        let preferences = account.metadata.get("@global");
        let pref = |key: &str| {
            preferences
                .and_then(|values| values.get(key))
                .map(String::as_str)
        };
        let muted = pref("preferences.notifications_muted").map_or_else(
            || pref("preferences.notifications") == Some("false"),
            |value| value == "true",
        );
        if muted
            || pref("preferences.notifications_muted_until")
                .and_then(|value| value.parse::<u64>().ok())
                .is_some_and(|until| until > now())
        {
            return Err(Muted);
        }
        let reply_author = event.reply_author.as_deref().filter(|id| !id.is_empty());
        let replied = reply_author == Some(account.id.as_str());
        let target = self
            .bot_index
            .conversations
            .get(&event.conversation)
            .ok_or(Ineligible)?;
        let (view, cursor, scope, room_wide) = if event.private {
            let key = target.strip_prefix("@private:").ok_or(Ineligible)?;
            let peer = helpers::private_peer(key, user).ok_or(Ineligible)?;
            // Only the recipient of this append can get a direct notification.
            if self.data.users.get(peer).ok_or(Ineligible)?.id != event.author {
                return Err(Ineligible);
            }
            (
                format!("@direct:{peer}"),
                format!("dm:{key}"),
                Scope::Private(event.conversation.clone()),
                false,
            )
        } else {
            let name = target;
            let room = self.data.rooms.get(name).ok_or(Ineligible)?;
            (
                name.clone(),
                format!("room:{name}"),
                Scope::Room(event.conversation.clone()),
                event.mention_all && room.members.contains(user),
            )
        };
        if !self.allows(Some(user), &scope, Action::Read)
            || self.read_position(user, &cursor) >= event.sequence
        {
            return Err(Ineligible);
        }
        let mentioned = event.mentions.contains(&account.id);
        let matches = match pref(&format!("preferences.notification.{}", event.conversation))
            .or_else(|| pref("preferences.notification.global"))
        {
            None => {
                let enabled = |key| {
                    pref(&format!("{key}.{}", event.conversation)).or_else(|| pref(key))
                        != Some("false")
                };
                let reply_matches = replied && enabled("preferences.notification_default_replies");
                if event.bot_author && reply_author.is_some() {
                    reply_matches
                } else {
                    let bot_excluded = event.bot_author
                        && enabled("preferences.notification_exclude_bots")
                        || event.bot_mention
                            && enabled("preferences.notification_exclude_bot_mentions");
                    !bot_excluded
                        && (reply_matches
                            || event.private && enabled("preferences.notification_default_direct")
                            || room_wide
                                && enabled("preferences.notification_default_mentions_all")
                            || mentioned && enabled("preferences.notification_default_mentions_me"))
                }
            }

            Some("mentions") => room_wide || mentioned,
            Some("off") => false,
            Some(rule) => notification_filter::parse(rule).is_ok_and(|rules| {
                notification_filter::matches(
                    &rules,
                    &notification_filter::Facts {
                        author: &event.author_name,
                        has_role: &|role| self.authorization.has_role(&event.author, &scope, role),
                        mentions_me: mentioned,
                        mentions_all: room_wide,
                        replies_to_me: replied,
                        contains_media: &|| {
                            *event
                                .media
                                .get_or_init(|| !media::media_references(&event.text).is_empty())
                        },
                        contains_keyword: &|keyword| event.text.contains(keyword),
                    },
                )
            }),
        };
        matches.then_some(view).ok_or(Ineligible)
    }
}
