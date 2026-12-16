//! Private account preferences share the persisted metadata override tree.
use super::*;

pub(crate) const PREFIX: &str = "preferences.";

#[derive(serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PinDirection {
    Up,
    Down,
}

pub(crate) fn validate(key: &str, value: &str) -> Result<(), EngineError> {
    if pin_id(key).is_some() {
        return if value == "false"
            || value
                .parse::<u64>()
                .is_ok_and(|n| n <= 9_007_199_254_740_991)
        {
            Ok(())
        } else {
            Err("Invalid user preference.".into())
        };
    }
    if default_notification_key(key) || scoped_default_id(key).is_some() {
        return if matches!(value, "true" | "false") {
            Ok(())
        } else {
            Err("Invalid user preference.".into())
        };
    }
    if key == "notification.global" || rule_scope_id(key).is_some() {
        return if matches!(value, "mentions" | "off") {
            Ok(())
        } else {
            notification_filter::parse(value).map(|_| ())
        };
    }
    let valid = match key {
        "notifications_muted_until" => value
            .parse::<u64>()
            .is_ok_and(|seconds| seconds <= 253_402_300_799),
        "theme" => matches!(value, "system" | "light" | "dark" | "custom"),
        "palette.base" | "palette.accent" | "palette.sidebar" => {
            (key == "palette.sidebar" && value == "auto")
                || (value.len() == 7
                    && value.starts_with('#')
                    && value.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit))
        }
        "font.chat" => value.parse::<u8>().is_ok_and(|n| (14..=24).contains(&n)),
        "font.ui" => value.parse::<u8>().is_ok_and(|n| (12..=18).contains(&n)),
        "message_preview_height" => value
            .parse::<u16>()
            .is_ok_and(|n| (256..=1024).contains(&n)),
        "message_bar_opacity" | "palette.text_tone" | "palette.border_strength" => {
            value.parse::<u8>().is_ok_and(|n| n <= 100)
        }
        "markdown"
        | "latex"
        | "name_colors"
        | "message_bars"
        | "name_borders"
        | "allow_html"
        | "external_avatars"
        | "notifications"
        | "notifications_muted"
        | "bot_status" => matches!(value, "true" | "false"),
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err("Invalid user preference.".into())
    }
}

fn default_notification_key(key: &str) -> bool {
    matches!(
        key,
        "notification_default_mentions_me"
            | "notification_default_mentions_all"
            | "notification_default_replies"
            | "notification_default_direct"
            | "notification_exclude_bots"
            | "notification_exclude_bot_mentions"
    )
}

fn rule_scope_id(key: &str) -> Option<&str> {
    conversation_id(key.strip_prefix("notification.")?)
}

fn scoped_default_id(key: &str) -> Option<&str> {
    let (setting, id) = key.split_once('.')?;
    default_notification_key(setting)
        .then(|| conversation_id(id))
        .flatten()
}

fn pin_id(key: &str) -> Option<&str> {
    conversation_id(key.strip_prefix("pinned.")?)
}

fn notification_id(key: &str) -> Option<&str> {
    rule_scope_id(key).or_else(|| scoped_default_id(key))
}

fn conversation_id(id: &str) -> Option<&str> {
    let is_uuid = |value: &str| {
        uuid::Uuid::parse_str(value).is_ok_and(|uuid| uuid.hyphenated().to_string() == value)
    };
    let valid = id.split_once(':').map_or_else(
        || is_uuid(id),
        |(left, right)| is_uuid(left) && is_uuid(right),
    );
    valid.then_some(id)
}

// Reserved preferences have validated keys and their own bounds. They
// cannot consume the existing 32-key allowance for profile/policy metadata.
pub(super) fn metadata_full(entries: &BTreeMap<String, String>, key: &str) -> bool {
    !key.starts_with(PREFIX)
        && !entries.contains_key(key)
        && entries
            .keys()
            .filter(|key| !key.starts_with(PREFIX))
            .count()
            >= 32
}

impl Engine {
    fn can_read_preference_conversation(&self, user: &str, id: &str) -> bool {
        use authorization::{Action, Scope};
        let Some(view) = self.bot_index.conversations.get(id) else {
            return false;
        };
        let scope = if let Some(key) = view.strip_prefix("@private:") {
            if helpers::private_peer(key, user).is_none() {
                return false;
            }
            Scope::Private(id.to_owned())
        } else {
            Scope::Room(id.to_owned())
        };
        self.allows(Some(user), &scope, Action::Read)
    }

    pub(crate) fn prepare_pin_move(
        &mut self,
        user: &str,
        id: &str,
        neighbor: &str,
        direction: PinDirection,
    ) -> Result<Option<metadata_write::PendingMetadata>, EngineError> {
        if !self.active(user)
            || !self.can_read_preference_conversation(user, id)
            || !self.can_read_preference_conversation(user, neighbor)
        {
            return Err(EngineError::Forbidden("Conversation unavailable.".into()));
        }
        let values = self.preferences(user);
        let mut pins: Vec<_> = values
            .iter()
            .filter_map(|(key, value)| Some((value.parse::<u64>().ok()?, pin_id(key)?)))
            .collect();
        pins.sort_unstable();
        let changed =
            || EngineError::Conflict("Pinned chats changed. Try moving the chat again.".into());
        let from = pins
            .iter()
            .position(|&(_, pin)| pin == id)
            .ok_or_else(changed)?;
        let to = pins
            .iter()
            .position(|&(_, pin)| pin == neighbor)
            .ok_or_else(changed)?;
        let moving_up = matches!(direction, PinDirection::Up);
        if from == to || (from > to) != moving_up {
            // A retry after a successful move should leave the resulting order alone.
            return Ok(None);
        }
        if pins[from.min(to) + 1..from.max(to)]
            .iter()
            .any(|&(_, pin)| self.can_read_preference_conversation(user, pin))
        {
            return Err(changed());
        }
        pins.swap(from, to);
        // Reassign ranks in one commit, including any pins with duplicate ranks.
        // Pins for inaccessible chats stay recorded with their stable identities.
        let before = MetadataChange::accounts(&self.data, [user.to_owned()], false);
        let result = (|| {
            let account = self
                .data
                .users
                .get_mut(user)
                .ok_or("Account unavailable.")?;
            let root = account.metadata.entry("@global".into()).or_default();
            for (position, (_, pin)) in pins.into_iter().enumerate() {
                root.insert(format!("{PREFIX}pinned.{pin}"), position.to_string());
            }
            self.capture_metadata(&before, vec![])
                .map(|pending| Some(pending.viewer_metadata()))
        })();
        before.restore(&mut self.data);
        result
    }

    pub(crate) fn preference_sync(&self) -> SyncVersion {
        SyncVersion {
            instance: self.instance.clone(),
            revision: self
                .revision
                .saturating_add(self.presence.revision)
                .saturating_add(self.read_clock),
        }
    }
    pub(crate) fn preferences(&self, user: &str) -> BTreeMap<String, String> {
        self.data
            .users
            .get(user)
            .and_then(|account| account.metadata.get("@global"))
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| {
                let key = key.strip_prefix(PREFIX)?;
                validate(key, value).ok()?;
                Some((key.to_owned(), value.clone()))
            })
            .collect()
    }

    /// Initialization fills only missing keys under the exclusive metadata fence.
    /// Normal writes patch individual keys; null leaves a key unset until login.
    pub(crate) fn prepare_preferences(
        &mut self,
        user: &str,
        values: BTreeMap<String, Option<String>>,
        initialize: bool,
    ) -> Result<Option<metadata_write::PendingMetadata>, EngineError> {
        let mut values = values;
        let deadline = "notifications_muted_until";
        if !initialize && values.contains_key("notifications_muted") {
            // Explicit mute and unmute supersede any temporary mute.
            values.insert(deadline.into(), None);
        } else if values.get(deadline).and_then(Option::as_deref) == Some("1h") {
            values.insert(deadline.into(), Some((now() + 3600).to_string()));
        }
        self.prepare_preferences_for(user, values, initialize, None)
    }

    pub(super) fn prepare_preferences_for(
        &mut self,
        user: &str,
        values: BTreeMap<String, Option<String>>,
        initialize: bool,
        verified_conversation: Option<&str>,
    ) -> Result<Option<metadata_write::PendingMetadata>, EngineError> {
        if !self.active(user) {
            return Err(EngineError::Forbidden("Account unavailable.".into()));
        }
        for (key, value) in &values {
            let sample = match key.as_str() {
                "notifications_muted_until" => "0",
                "theme" => "system",
                "palette.base" | "palette.accent" => "#000000",
                "palette.sidebar" => "auto",
                "font.chat" => "16",
                "font.ui" => "14",
                "message_bar_opacity" | "palette.text_tone" | "palette.border_strength" => "50",
                "message_preview_height" => "256",
                key if key == "notification.global" || rule_scope_id(key).is_some() => "none",
                _ => "false",
            };
            validate(key, value.as_deref().unwrap_or(sample))?;
            if let Some(id) = notification_id(key)
                .or_else(|| pin_id(key).filter(|_| value.as_deref().is_some_and(|v| v != "false")))
                .filter(|_| value.is_some())
                && verified_conversation != Some(id)
                && !self.can_read_preference_conversation(user, id)
            {
                return Err(EngineError::Forbidden("Conversation unavailable.".into()));
            }
        }
        let before = MetadataChange::accounts(&self.data, [user.to_owned()], false);
        let result = (|| {
            let account = self
                .data
                .users
                .get_mut(user)
                .ok_or("Account unavailable.")?;
            let root = account.metadata.entry("@global".into()).or_default();
            let (mut notifications, mut pins) = root
                .keys()
                .filter_map(|key| key.strip_prefix(PREFIX))
                .fold((0usize, 0usize), |(notifications, pins), key| {
                    (
                        notifications + usize::from(notification_id(key).is_some()),
                        pins + usize::from(pin_id(key).is_some()),
                    )
                });
            for (preference, value) in values {
                let key = format!("{PREFIX}{preference}");
                let present = root.contains_key(&key);
                if initialize && present {
                    continue;
                }
                let notification = usize::from(notification_id(&preference).is_some());
                let pin = usize::from(pin_id(&preference).is_some());
                if let Some(value) = value {
                    if !present {
                        notifications += notification;
                        pins += pin;
                        if notification != 0 && notifications > 2048 {
                            return Err("Too many conversation notification settings.".into());
                        }
                        if pin != 0 && pins > 2048 {
                            return Err("Too many pinned chat settings.".into());
                        }
                    }
                    root.insert(key, value);
                } else if !initialize && root.remove(&key).is_some() {
                    notifications -= notification;
                    pins -= pin;
                }
            }
            account.metadata.retain(|_, entries| !entries.is_empty());
            if before.unchanged(&self.data) {
                return Ok(None);
            }
            self.capture_metadata(&before, vec![])
                .map(|pending| Some(pending.viewer_metadata()))
        })();
        before.restore(&mut self.data);
        result
    }
}
