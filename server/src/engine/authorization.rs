//! Scoped additive grants with room-specific media restrictions.
use super::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

macro_rules! actions {
    ($($variant:ident => $name:literal),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        pub enum Action { $($variant),+ }
        impl Action {
            pub const ALL: &[Self] = &[$(Self::$variant),+];
            pub fn name(self) -> &'static str { match self { $(Self::$variant => $name),+ } }
            fn bit(self) -> u64 { 1u64 << (self as u32) }
            fn parse(name: &str) -> Option<Self> { Self::ALL.iter().copied().find(|a| a.name() == name) }
        }
    }
}
actions! {
    Discover => "r:room.discover",
    Read => "r:message.read",
    Metadata => "r:message.metadata",
    Members => "r:member.list",
    AccountMetadataRead => "r:account.metadata",
    AccountMetadataWrite => "x:account.metadata",
    Directory => "r:account.list",
    Config => "r:server.config",
    PolicyRead => "r:policy.read",
    Send => "w:message.create",
    MentionAll => "w:message.mention.all",
    MediaUpload => "w:media.upload",
    React => "w:message.react",
    EditOwn => "w:message.edit.own",
    EditAny => "w:message.edit.any",
    RetractOwn => "w:message.retract.own",
    RetractAny => "w:message.retract.any",
    CreateRoom => "w:room.create",
    Direct => "w:private.create",
    DisplayNameAny => "w:account.displayname.any",
    DisplayNameOwn => "w:account.displayname.own",
    RenameOwn => "w:account.rename.own",
    RenameAny => "x:account.rename.any",
    ColorOwn => "w:account.color.own",
    ColorAny => "w:account.color.any",
    Password => "w:account.password.own",
    Invite => "x:member.add",
    Kick => "x:member.remove",
    Join => "x:room.join",
    DeleteRoom => "x:room.delete",
    RenameRoom => "x:room.rename",
    Transfer => "x:room.owner.transfer",
    Clean => "x:history.clean",
    CreateAccount => "x:account.create",
    ManageInvites => "x:invite.manage",
    Reset => "x:account.password.reset",
    Disable => "x:account.disable",
    Enable => "x:account.enable",
    DeleteAccount => "x:account.delete",
    AssignAdmin => "x:group.admin.assign",
    PolicyWrite => "x:policy.change",
    Sudo => "x:command.sudo",
    BotCredentials => "x:bot.credentials",
    BotConfigRead => "r:bot.config",
    BotConfigWrite => "w:bot.config",
    RoomAvatar => "w:room.avatar",
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    User,
    Admin,
    Su,
}
impl Group {
    pub fn name(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Admin => "admin",
            Self::Su => "su",
        }
    }
    pub fn parse(name: &str) -> Result<Self, EngineError> {
        match name {
            "user" => Ok(Self::User),
            "admin" => Ok(Self::Admin),
            "su" => Ok(Self::Su),
            _ => Err("Group must be user, admin or su.".into()),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(tag = "type", content = "id", rename_all = "snake_case")]
pub enum Scope {
    Server,
    Room(String),
    Account(String),
    Private(String),
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", content = "id", rename_all = "snake_case")]
pub enum Subject {
    Account(String),
    Group(Group),
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Assignment {
    pub account_id: String,
    pub group: Group,
    pub scope: Scope,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Grant {
    pub owner: bool,
    pub subject: Subject,
    pub scope: Scope,
    pub permissions: BTreeSet<String>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Audit {
    #[serde(default)]
    pub id: String,
    pub time: u64,
    pub actor_id: String,
    pub operation: String,
    pub target: String,
}
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Policy {
    pub revision: u64,
    pub assignments: Vec<Assignment>,
    pub grants: Vec<Grant>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub media_revocations: BTreeMap<String, BTreeSet<String>>,
    pub audit: VecDeque<Audit>,
}
#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct Rights {
    actions: u64,
    commands: u64,
}
impl Rights {
    fn add(&mut self, other: Self) {
        self.actions |= other.actions;
        self.commands |= other.commands;
    }
    pub fn has(self, action: Action) -> bool {
        self.actions & action.bit() != 0
    }
    pub(in crate::engine) fn command(self, command: &str) -> bool {
        command_bit(command).is_some_and(|b| self.commands & b != 0)
    }
    pub(in crate::engine) fn can_delegate_members(self) -> bool {
        let member = member_rights();
        member.actions & !self.actions == 0 && member.commands & !self.commands == 0
    }
    fn insert(&mut self, name: &str) -> Result<(), EngineError> {
        if let Some(action) = Action::parse(name) {
            self.actions |= action.bit();
        } else if let Some(bit) = command_bit(name) {
            self.commands |= bit;
        } else {
            return Err(EngineError::Invalid(format!("Unknown permission: {name}")));
        }
        Ok(())
    }
    pub fn names(self) -> Vec<String> {
        Action::ALL
            .iter()
            .filter(|a| self.has(**a))
            .map(|a| a.name().to_owned())
            .collect()
    }
}
const COMMANDS: &[&str] = &[
    "/user",
    "/room",
    "/help",
    "/whoami",
    "/rename",
    "/passwd",
    "/ls",
    "/members",
    "/history",
    "/join",
    "/leave",
    "/tell",
    "/react",
    "/edit",
    "/retract",
    "/reply",
    "/new",
    "/add",
    "/kick",
    "/rm",
    "/grant",
    "/revoke",
    "/configs", // Retained only to read legacy persisted grants; no executable command.
    "/clean",
    "/clear",
    "/logout",
    "/reset",
    "/disable",
    "/enable",
    "/debug",
    "/permissions",
    "/man",
    "/owner",
    "/sudo",
    "/bot",
    "/invite",
    "/system",
];
fn direct_grant(parts: &[&str]) -> bool {
    parts.len() >= 4
        && (parts
            .get(2)
            .is_some_and(|value| Group::parse(value).is_err())
            || parts.get(3).is_some_and(|value| {
                value.starts_with('/')
                    || ["r:", "w:", "x:"]
                        .iter()
                        .any(|prefix| value.starts_with(prefix))
            }))
}

fn command_bit(name: &str) -> Option<u64> {
    COMMANDS
        .iter()
        .position(|c| *c == name)
        .and_then(|n| u32::try_from(n).ok())
        .map(|n| 1u64 << n)
}
fn rights(actions: &[Action], commands: &[&str]) -> Rights {
    let mut result = Rights::default();
    for a in actions {
        result.actions |= a.bit();
    }
    for c in commands {
        if let Some(bit) = command_bit(c) {
            result.commands |= bit;
        }
    }
    result
}
fn member_rights() -> Rights {
    rights(
        &[
            Action::Discover,
            Action::Join,
            Action::Read,
            Action::Members,
            Action::Send,
            Action::MediaUpload,
            Action::React,
            Action::EditOwn,
            Action::RetractOwn,
        ],
        &[
            "/user", "/room", "/members", "/history", "/react", "/edit", "/retract", "/reply",
        ],
    )
}
fn manager_rights() -> Rights {
    rights(
        &[
            Action::Discover,
            Action::Metadata,
            Action::PolicyRead,
            Action::PolicyWrite,
            Action::Invite,
            Action::Kick,
            Action::Join,
            Action::DeleteRoom,
            Action::RenameRoom,
            Action::Clean,
            Action::Transfer,
        ],
        &[
            "/user",
            "/room",
            "/add",
            "/kick",
            "/rm",
            "/clean",
            "/grant",
            "/revoke",
            "/owner",
            "/rename",
            "/permissions",
            "/debug",
        ],
    )
}
fn group_rights(group: Group, scope: &Scope) -> Rights {
    if group == Group::Su {
        let mut r = rights(Action::ALL, COMMANDS);
        if !matches!(scope, Scope::Room(_)) {
            r.actions &= !(Action::ColorOwn.bit()
                | Action::ColorAny.bit()
                | Action::DisplayNameOwn.bit()
                | Action::DisplayNameAny.bit()
                | Action::RoomAvatar.bit());
        }
        return r;
    }
    if matches!(scope, Scope::Room(_)) {
        let mut r = member_rights();
        if group == Group::Admin {
            r.add(manager_rights());
        }
        return r;
    }
    if !matches!(scope, Scope::Server) {
        return Rights::default();
    }
    let mut r = rights(
        &[
            Action::Directory,
            Action::Password,
            Action::RenameOwn,
            Action::Direct,
        ],
        &[
            "/user",
            "/room",
            "/help",
            "/man",
            "/whoami",
            "/rename",
            "/passwd",
            "/ls",
            "/join",
            "/leave",
            "/tell",
            "/clear",
            "/logout",
            "/permissions",
        ],
    );
    if group == Group::Admin {
        r.add(rights(
            &[
                Action::CreateRoom,
                Action::AccountMetadataRead,
                Action::CreateAccount,
                Action::ManageInvites,
                Action::Disable,
                Action::Enable,
                Action::DeleteAccount,
                Action::AssignAdmin,
                Action::Config,
                Action::BotCredentials,
                Action::BotConfigRead,
                Action::BotConfigWrite,
                Action::PolicyRead,
            ],
            &[
                "/new", "/disable", "/enable", "/rm", "/grant", "/revoke", "/debug", "/bot",
                "/invite",
            ],
        ));
    }
    r
}
fn describe_rights(rights: Rights) -> String {
    let mut sections = Vec::new();
    for (prefix, title) in [
        ("r:", "Read actions"),
        ("w:", "Write actions"),
        ("x:", "Management actions"),
    ] {
        let items = rights
            .names()
            .into_iter()
            .filter(|name| name.starts_with(prefix))
            .map(|name| format!("- `{name}`"))
            .collect::<Vec<_>>()
            .join("\n");
        sections.push(format!(
            "### {title}\n\n{}",
            if items.is_empty() { "None." } else { &items }
        ));
    }
    let commands = crate::commands::available(true, false)
        .iter()
        .filter(|command| rights.command(command.name))
        .map(|command| {
            if command.requirements.is_empty() {
                format!("- `{}` — command grant only.", command.name)
            } else {
                format!("- `{}` — Requires: {}.", command.name, command.requirements)
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    sections.push(format!("### Command grants\n\n{}\n\nA command grant does not grant its action permissions. Requirements are checked on each target.", if commands.is_empty() { "None." } else { &commands }));
    sections.join("\n\n")
}
#[derive(Default)]
pub(super) struct CompiledPolicy {
    #[cfg(test)]
    pub(super) revision: u64,
    scopes: HashMap<String, HashMap<Scope, Rights>>,
    pub(super) groups: HashMap<String, BTreeSet<Group>>,
    scoped_groups: HashMap<String, HashMap<Scope, BTreeSet<Group>>>,
    pub(super) media_revocations: BTreeMap<String, BTreeSet<String>>,
}
impl CompiledPolicy {
    pub(super) fn has_role(&self, id: &str, scope: &Scope, role: Group) -> bool {
        self.groups
            .get(id)
            .is_some_and(|roles| roles.contains(&role))
            || self
                .scoped_groups
                .get(id)
                .and_then(|scopes| scopes.get(scope))
                .is_some_and(|roles| roles.contains(&role))
    }

    pub(super) fn effective_for(&self, id: &str, scope: &Scope) -> Rights {
        let mut r = self
            .scopes
            .get(id)
            .and_then(|scopes| scopes.get(&Scope::Server))
            .copied()
            .unwrap_or_default();
        // Room profile capabilities never inherit from a global scope.
        r.actions &= !(Action::ColorOwn.bit()
            | Action::ColorAny.bit()
            | Action::DisplayNameOwn.bit()
            | Action::DisplayNameAny.bit()
            | Action::RoomAvatar.bit());
        if matches!(scope, Scope::Room(_))
            && self
                .groups
                .get(id)
                .is_some_and(|groups| groups.contains(&Group::Su))
        {
            r.add(rights(
                &[
                    Action::ColorOwn,
                    Action::ColorAny,
                    Action::DisplayNameOwn,
                    Action::DisplayNameAny,
                    Action::RoomAvatar,
                ],
                &[],
            ));
        }
        if scope != &Scope::Server {
            r.add(
                self.scopes
                    .get(id)
                    .and_then(|scopes| scopes.get(scope))
                    .copied()
                    .unwrap_or_default(),
            );
        }
        if let Scope::Private(key) = scope
            && key.split_once(':').is_some_and(|(a, b)| a == id || b == id)
            && self.groups.get(id).is_some_and(|groups| !groups.is_empty())
        {
            r.add(member_rights());
            if self
                .groups
                .get(id)
                .is_some_and(|groups| groups.contains(&Group::Admin))
            {
                r.add(rights(&[Action::Metadata], &["/debug"]));
            }
        }

        if let Scope::Room(room_id) = scope
            && !self
                .groups
                .get(id)
                .is_some_and(|groups| groups.contains(&Group::Su))
            && self
                .media_revocations
                .get(id)
                .is_some_and(|rooms| rooms.contains(room_id))
        {
            r.actions &= !Action::MediaUpload.bit();
        }
        if !matches!(scope, Scope::Room(_)) {
            r.actions &= !(Action::ColorOwn.bit()
                | Action::ColorAny.bit()
                | Action::DisplayNameOwn.bit()
                | Action::DisplayNameAny.bit()
                | Action::RoomAvatar.bit());
        }
        if !matches!(scope, Scope::Room(_) | Scope::Server) {
            r.actions &= !Action::MentionAll.bit();
        }
        r
    }
    pub(super) fn changed_profiles(&self, other: &Self) -> BTreeSet<String> {
        self.scopes
            .keys()
            .chain(other.scopes.keys())
            .chain(self.groups.keys())
            .chain(other.groups.keys())
            .chain(self.media_revocations.keys())
            .chain(other.media_revocations.keys())
            .filter(|id| {
                self.scopes.get(*id) != other.scopes.get(*id)
                    || self.groups.get(*id) != other.groups.get(*id)
                    || self.media_revocations.get(*id) != other.media_revocations.get(*id)
            })
            .cloned()
            .collect()
    }
    pub(super) fn compile(data: &Data) -> Result<Self, EngineError> {
        let mut result = Self {
            #[cfg(test)]
            revision: data.policy.revision,
            media_revocations: data.policy.media_revocations.clone(),
            ..Self::default()
        };
        for a in &data.policy.assignments {
            if a.group == Group::Su && a.scope != Scope::Server {
                return Err("su assignments must have global scope.".into());
            }
            result
                .scopes
                .entry(a.account_id.clone())
                .or_default()
                .entry(a.scope.clone())
                .or_default()
                .add(group_rights(a.group, &a.scope));
            if a.scope == Scope::Server {
                result
                    .groups
                    .entry(a.account_id.clone())
                    .or_default()
                    .insert(a.group);
            } else {
                result
                    .scoped_groups
                    .entry(a.account_id.clone())
                    .or_default()
                    .entry(a.scope.clone())
                    .or_default()
                    .insert(a.group);
            }
        }
        for room in data.rooms.values() {
            result
                .scopes
                .entry(room.owner_id.clone())
                .or_default()
                .entry(Scope::Room(room.id.clone()))
                .or_default()
                .add(rights(&[Action::MentionAll, Action::RoomAvatar], &[]));
        }
        for grant in &data.policy.grants {
            let mut mask = Rights::default();
            for p in &grant.permissions {
                // Older databases may contain a grant for the removed browser command.
                if p == "/console" {
                    continue;
                }
                if matches!(p.as_str(), "w:account.color.own" | "w:account.color.any")
                    && !matches!(grant.scope, Scope::Room(_))
                {
                    return Err("Color grants require a room scope.".into());
                }
                if p == Action::MentionAll.name()
                    && !matches!(grant.scope, Scope::Room(_) | Scope::Server)
                {
                    return Err("@all grants require a room or global scope.".into());
                }
                if p == Action::RoomAvatar.name() && !matches!(grant.scope, Scope::Room(_)) {
                    return Err("Room avatar grants require a room scope.".into());
                }
                mask.insert(p)?;
            }
            let ids: Vec<_> = match &grant.subject {
                Subject::Account(id) => vec![id.clone()],
                Subject::Group(group) => result
                    .groups
                    .iter()
                    .filter(|(_, groups)| groups.contains(group))
                    .map(|(id, _)| id.clone())
                    .collect(),
            };
            for id in ids {
                result
                    .scopes
                    .entry(id)
                    .or_default()
                    .entry(grant.scope.clone())
                    .or_default()
                    .add(mask);
            }
        }
        Ok(result)
    }
}

mod access;
mod commands;
