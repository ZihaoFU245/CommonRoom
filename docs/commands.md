# Commands

`/version` is a browser-local command that shows the UI package version and full
Git `HEAD` commit captured when the UI was built (or the development server
started). It appears in completion and `/help`, needs no command grant, and keeps
its output in the current tab. Extra arguments are rejected.

Run `chatd --version` (or `./chatd --version`) to print the server package version
and full build-time commit and exit before opening data or starting the listener.
Both commands work in debug and release builds. Builds from source archives
without Git metadata show `unknown` for the commit. The UI and server report
their own builds, so separately deployed artifacts may show different commits.

Run `chatd --help` for server startup and maintenance commands.
[Data](data.md#database-maintenance) covers schema migration and integrity checks.
[PostgreSQL](postgresql.md#transfer-an-existing-head-sqlite-database) covers transfer.

Type commands in the composer. `/help` lists commands permitted here; `/man user`,
`/man room`, and `/man grant` explain syntax and authorization. Commands check both
the selected context and the target. Output stays in this view and tab until reload.
Passwords are masked. Shift+Enter adds a line, and Tab completes. Enter sends
by default on desktop and adds a line in compact or touch input mode.
Enable **Always send with Enter** in Settings → Preferences to send with Enter
regardless of viewport size or pointer input. This setting is saved in the current browser.

## Registration invites

```text
/invite new
/invite ls
/invite revoke <id>
```

Issue and manage invites from the Console or a context that allows `/invite`.
Global admins have both required grants, `/invite` and `x:invite.manage` at
`@global`. Give the code from `/invite new` to the recipient privately. The
code has 12 letters or digits in three groups of four, such as `K7MP-4WXH-N8RQ`.
Lowercase and omitted hyphens are accepted. The recipient selects the issuing
server on the sign-in screen and chooses
**Register** to enter the code, a username, and a password twice. Each code
expires 24 hours after issuance and creates one ordinary user account. An
account creation failure leaves a valid code usable. A successful registration
returns the recipient to sign-in with their username filled in.

`/invite ls` shows public IDs, status, and expiry in UTC Unix seconds. Use the ID
to revoke an active invite. Tab completes `new`, `ls`, `revoke`, and
active invite IDs after `/invite revoke`. Codes appear only in the issuance response. A server
holds up to 1,024 invite records and prunes records seven days past expiry when
issuing new invites.

## Users

```text
/user ls [scope]
/user get who [key] [scope]
/user set who key value [scope]
/user rename [who] new-name
/user new name password [user|admin]
/user delete who
/user disable who
/user enable who
/user passwd old-password new-password
/user reset who key|@all [scope]
/user reset who password new-password
```

`/user disable` revokes sessions, removes room memberships and room-scoped
roles/grants, and transfers owned rooms to su (the console principal). Global
roles and grants remain stored but cannot be used while disabled. `/user enable`
allows login again; it does not restore previous room access or ownership.

Omitted scope uses the selected room; Console/stdin use `@global`.
In private views, specify a room or `@global` for user lists/metadata. `#support` names a room explicitly. `/user ls` lists its members using `r:member.list`;
global listing requires `r:account.list`. Entries use `username(displayname)` with the effective name for that scope. `/user rename robert` renames yourself.
Names use 1–32 Unicode characters without whitespace, controls, or ASCII
punctuation except `_` and `-`.

Each account has a global root and sparse room branches. `/user get bob #support`
(or `/user get bob` while in that room) displays a `#support` section and, with
account/global read authority, an `@global` section. Global entries show values without hints. Room entries show `set here` or
`inherited`. Room overrides take precedence; `@unset`
removes the override and restores inheritance. Custom keys inherit too, but global
custom values appear only with permission to read that account's global metadata.
Room managers without that permission see local custom values and effective media/cleanup
limits. `media.user_quota` and read-only `media.usage` appear only in the global
section and are never room overrides. `/user get bob media.usage @global` returns
current charged bytes using upload quota accounting, including pending uploads,
attachments/avatars awaiting storage cleanup, and library ownership charges.
The value is computed live with source `computed`, never stored as metadata, and
is included in unfiltered reads. Global admins and other callers with account
metadata read authority can inspect it; room-only managers cannot. Set, unset and
reset attempts are rejected; whole-scope resets do not change usage. `/user get @all #support` applies the same view to every member.
Metadata never grants permissions. The public global avatar link, `displayname`, and the `color` key
(global value plus room overrides) are public profile projections; color data is sent only to browsers that opt in. `color` accepts one
of 16 palette names (`red` … `pink`) at `@global` or a room. Accounts change their own color
from Settings › Appearance when Show name colors is enabled. Their global default needs
no color permission. In a room, `w:account.color.own` permits changing their own
override; `w:account.color.any` permits changing members' overrides and is assigned
to the owner. Both grants are room-only and absent from global/group bundles.
First admission adds a direct own-color grant; re-adding an existing member or
reassigning a group does not restore a revoked grant. Owners can set a managed
color and remove that direct grant:

```text
/user set bob color blue #support
/revoke bob #support w:account.color.own
```

Bob can still change his root default, but cannot set or clear this room override.
`/user reset bob color #support` restores inheritance; `/grant bob #support w:account.color.own` restores self-editing. Tab completes `color`, the palette and `@unset`.
Display names use `displayname` in the same override tree. Settings › Account edits
the global default by default; the adjacent scope selector also offers rooms with
permission to change your own display name. The summary uses a table of explicit names and
their Global or room scope; it says the display name is unset when no records exist.
Edit reveals Remove controls for records you can change. Unsaved input is preserved
when switching scopes. If room access or editing permission is lost, the selected
scope and draft remain in place; saving requires choosing an available scope. Removing a record or
saving a blank field unsets that scope and restores its fallback. Duplicate names and spaces are
allowed (1–256 UTF-8 bytes without controls). Username remains the unique login,
mention and command identifier. Chat, private-chat labels and online users show
display names with username tooltips. Room overrides use the same commands:

```text
/user set bob displayname Bobby #support
/revoke bob #support w:account.displayname.own
/user reset bob displayname #support
```

Root ownership needs no displayname grant. Room `w:account.displayname.own` and
`w:account.displayname.any` mirror the color grants, including bulk writes, protected
su accounts, first-admission grants and owner delegation. Unset room values fall
back to the global display name, then username. Existing memberships/grants are
preserved on upgrade; su can grant these new room permissions explicitly.

Read your own metadata;
other users require `r:account.metadata` at global/account scope or room policy
management. Color writes follow the ownership/room grants above, including bulk color
updates with `color.any`. Display name writes follow the equivalent displayname grants described below. Other metadata writes and bulk resets remain su-only. Global admins
receive `r:account.metadata` for reading; room policy managers may inspect their
members' room metadata. `x:account.metadata` remains reserved for su, and an
explicit write flag does not bypass this restriction. Stdin and authorized
`/sudo` commands act with su authority.

```text
/user set bob media.max_size 10m #support
/user set @all media.max_age 7d #support
/user set bob media.user_quota 100m @global
/user set bob label reviewer
/user set bob label @unset
```

Keys use 1–64 lowercase letters, digits, `.`, `_`, or `-`. Values are single tokens
up to 256 UTF-8 bytes without controls; each scope holds at most 32 keys. `@unset`
removes a key. `media.max_size` means bytes per file, `media.max_age` accepts
s/m/h/d/w durations or `-1` for permanent, and `media.user_quota` is a global
account byte quota. Positive size/quota values cannot exceed server ceilings.
Room media values override global values, then server defaults; getters show
effective media values, including inherited values and server defaults. Only su may change limits, within the server ceilings.
Unknown `media.*` keys are rejected. Custom keys never change permissions. `/user get bob @all` reads all keys;
`/user get @all @all` reads all users and keys in the selected scope.

Account rename preserves identity, metadata, history and cursors. Deletion
revokes sessions and removes private conversations, retaining room messages as
`name (deleted)`. Reusing a name inherits no old data. Ordinary admins cannot
delete themselves or the last active admin; password resets need explicit rights.

## Rooms

```text
/room ls
/room new #name
/room delete #name
/room rename #name new-name
/room join #name
/room leave [#name]
/room add who [#name]
/room kick who [#name]
/room owner who [#name]
```

Explicit room scopes require `#name`. Listing shows global rooms you can discover/read.
New rooms are invitation-only, with ownership and participant/management grants
assigned to the creator. Each operation requires its matching action grant. `/room add bob` invites Bob
to the selected room; `/room add bob #support` names a target explicitly.
Room info offers a batch Add member picker to users with the room's add grant.
Users with the room's remove grant can choose Kick from a member's action menu
and confirm removal. The room owner is protected from removal.
`add`, `kick`, `owner` and `leave` all allow the room argument to be omitted.
Ordinary joins open authorized rooms; su and sudo joins also save membership.
Owners must transfer before leaving or being removed. Rename preserves identity,
scoped metadata, history, grants and cursors. Deletion removes room metadata;
reusing the name starts fresh. Browser deletion asks for confirmation before sending.

## Grants and bulk selection

```text
/grant user|@all group [#room|@global]
/grant user|@all scope permission
/revoke user|@all group [#room|@global]
/revoke user|@all scope permission
```

`@all` selects every active account globally, or all active members of the named
room. Grant/revoke retain explicit direct-permission scopes; group assignments
without a room remain global; explicit `@global` is equivalent. A room group grant
that admits a new member also requires `x:member.add` and participant delegation
authority. For example `/grant @all #support w:media.upload` restores room uploads and
`/revoke @all #support /reply` removes direct reply-command grants. Existing group
rights still apply. All targets are authorized against the original policy;
any rejection or failed database write rolls back the complete batch. Protected
su accounts, ownership, delegation and last-active-admin checks still apply.
Metadata `@all` similarly includes every account/member in its scope (including
disabled accounts). No selector silently skips protected users.
`media.user_quota` always writes the global root. Its omitted-scope shorthand keeps
`@all` selection in the current view: `/user set @all media.user_quota 128m` in a
room updates only that room's members. Add `@global` explicitly to select all accounts.
The same rule applies to quota reset.

Grant/revoke only change access. Upload size, retention and byte quota belong in
`/user set`; extra media arguments on `/grant` are rejected. Cleanup's existing
limits also belong in metadata through `history.clean_min_age`. See `/man permissions`,
`/man groups`, and `/man scopes` for action/command grants and predefined bundles.

## System operations

```text
/system
/system configs
/system metrics
/system metrics --txt
```

`/system` and its subcommands require a global `/system` command grant (included
for su). Use `/grant alice @global /system` to delegate read access. Stdin and authorized `/sudo`
are supported. Configuration inspection uses `/system configs`; `/configs` is
not executable.
`/system metrics --txt` returns the complete report in one plain text Markdown
code block for sharing. Configuration is a Markdown JSON block; default metrics use Markdown tables and show
cache hit rates, misses/evictions, shard occupancy, unread/snapshot results,
database-pool statistics, configured/available worker capacity, HTTP route latency
buckets, connection occupancy, overload/timeouts and operation-ordering waits. Counters are collected
cheaply since startup, with no periodic logging/profiling. See
[Server caches and system metrics](cache.md) and `/man system` for definitions.

## Other commands and browser aliases

Message commands (`/tell`, `/history`, `/reply`, `/react`, `/edit`, `/retract`),
`/permissions`, `/sudo`, `/bot`, `/system`, `/clean`, `/debug`, `/whoami`,
`/logout`, `/help` and `/man` retain their purposes.
`/clear` dismisses command output in the current chat in this tab.
`/clean age scope [--dry-run]` always requires an explicit scope. Use `#ROOM`,
`@direct:USER` for your existing private chat, `@private:a:b` for one pair,
`@private` for all private chats, or `@global` for all conversations. `@all` is
an explicit global alias. Both `/clean` and `x:history.clean` must allow every
target, including private chats; participants have no cleanup permission by
default. Su may delegate private cleanup with explicit command and action grants.
`--dry-run` checks access and counts messages/references without database writes.
Execution with no matching messages makes no writes or revision/audit changes.
Execution deletes matching history atomically; any denied target or failed
storage write rejects the whole operation. Reports distinguish message/reference
removal from later storage cleanup and quota release. Shared media remains while
retained messages reference it. See `/man clean` for examples. Configuration changes require a restart.

`/alias rooms /room ls` saves a browser command prefix. Expansion happens once,
preserves arguments, and works inside `/sudo`; it never adds permissions.
Settings → Alias manages mappings in localStorage, shared by accounts in that
browser profile. `/alias` and `/sudo` cannot be remapped. Deletes and retractions,
including aliases and sudo, ask for browser confirmation; stdin acts directly.

## Messages and settings

Private conversations appear after exchanging messages. Start one with
`/tell USER MESSAGE`; ordinary text in that private view sends to the peer.
Opening a conversation loads a 100-message page; scroll to load older/newer pages. Each browser conversation has a sliding 1,000-message cache and only visible rows are mounted. `/history 1000 1099` prints messages whose global sequences are in that inclusive range, without fetching earlier messages. Use `/history #study` to read the latest 100 messages from another authorized room without selecting it. Explicit room names require `#`. `/history` reads the latest 100 messages in the current conversation, including a selected private chat. Ranges apply only to the current conversation. A wide range returns at most 100 messages; continue after the last printed sequence.

Messages stay left-aligned, with local dates and times. Consecutive messages
from the same sender group within five minutes; commands break the group.
A message containing exactly one emoji appears at three times the chat font
size, including emoji sequences such as flags and skin-tone variants.
Unread badges count unread incoming messages. Opening a view starts at the first
unread message; Jump to unread returns there while browsing. Only visible
messages in a focused tab advance the read cursor, which syncs across devices.

Hover actions (always shown on touch devices) provide reply, retract, and
emoji/custom reactions. Whole-message replies save up to 160 characters of
plain text and show a small thumbnail for the first managed Markdown image,
including SVG uploads. Markdown formatting and image labels are omitted.
Plain-text messages retain their literal text. Clicking the quote jumps to the
original, loading its history page when its sequence is known. Older quotes can
still reveal originals in the loaded history, including unmounted virtual rows.
Retracting clears retained reply previews; expiring a
message preserves them. Reactions accept 1–128 Unicode characters without
controls, with up to 32 reactions per message. `/debug on` shows expandable
metadata only where permitted; it resets on refresh or permission revocation.

`@USERNAME` mentions complete room members or the private peer. Email addresses
are excluded. In rooms, authorized senders can use lowercase `@all` in a new
message or reply to notify every other member with read access. The composer
suggests it when available. Markdown code, inline HTML code, and link
destinations generate no room-wide alert. The same applies to private messages,
edits, and sends without the grant.
Alert detection uses server-side Markdown and is independent of each
reader's formatting preferences. A literal `@all` inside LaTeX math or
inline HTML that hides its text can still notify the room. Use inline code
for examples that should stay silent.
New accounts cannot take the username `all`. In rooms with a legacy member
named `all`, `@all` addresses that account individually.

The profile bell and `/notifications mute|unmute` control alerts for your account.
On browsers supporting window reuse, launching the installed app focuses its
most recently used window. Notification shortcuts leave the current chat open.
The installed app’s shortcut menu opens **Settings**
or changes alerts with **Mute**, **Mute for 1 hour**, and **Unmute**.
The one-hour mute applies across devices even when the app is closed. Using it
again restarts the hour and leaves an indefinite mute in place. **Unmute** ends
both kinds of mute. Ordinary browser tabs ignore mute shortcuts.
Mute suppresses alerts in open tabs and prevents Web Push to installed
subscriptions. A focused tab suppresses alerts for the conversation it is showing.
`/notifications install|uninstall` opens Settings → Notifications, where the
background notification button installs or removes the current browser subscription.

By default, incoming private messages, direct mentions, authorized room-wide
mentions, and replies to your messages alert. Open-tab alerts show a preview.
Push alerts show the sender and a short message preview. Tap an alert to open
the conversation.
By default, alerts skip unthreaded bot messages and messages that mention bots.
The built-in filter sends bot replies only to the author of the message they
reply to. Settings can include unthreaded bot messages and bot mentions in
that built-in filter. An explicit filter replaces the built-in filter, including
its bot rules. For example, `all` matches bot messages, bot mentions, and bot
replies in its scope. Read access and mute still apply.

In Settings → Notifications, choose Global, a room, or a DM under Default
notifications. Each conversation inherits the global options until you change
them for that conversation. Use **Use global defaults** to clear its overrides.
Custom filters take precedence over these options.

Use `/notifications status` to view the global filter, conversation overrides,
and mute state. Each global default matcher has its own Delete button. Deleting
a saved scope filter restores inheritance for that scope. Reset to default clears
saved filters and restores all default matchers and bot settings.
It preserves mute state and browser subscriptions. Use `/man notifications`
for help, `/notifications filter <rules> <scope>` to replace a filter, and
`/notifications filter default <scope>` to clear it. Scope can be `global`,
`here`, `#room`, or `@direct:username`. A conversation filter takes precedence
over the global filter. A global filter takes precedence over the defaults.

Separate matchers with semicolons, then put one scope at the end after a space.
Any matching entry alerts. Use `all` or `none`
alone to allow or suppress all eligible messages in a scope. Predicates include
`user_is:name`, `user_not:name`, `user_role:user|admin|su`,
`mentions_me`, `mentions_all` (or `@all`), `is_reply_to_me`, `contains_keyword:phrase`,
and `contains_media` (managed attachments). Roles resolve using global and
conversation assignments. Keyword matching is case-sensitive.
`/notifications filter user_is:alice contains_keyword:incident; mentions_me #ops`
alerts on Alice's messages containing “incident” and on mentions of you.
Room and contact info expose the same custom matcher syntax under Notifications.
Add filter rule builds a matcher, including an optional keyword for actor
matchers. Match and Actor use the themed, keyboard-accessible picker with
reduced-motion-aware transitions. Separate rules are OR alternatives; an actor
and its optional keyword are AND conditions. Keywords are case-sensitive.
General nested AND/NOT expressions are not part of the filter grammar.
Each saved rule is removable. The page's reset clears the
conversation overrides and restores global inheritance.
Tab completes notification operations, matchers, actor names and roles, and scopes.

Composer suggestions show one level at a time: `/u` offers `/user`,
`/user ` offers subcommands, and `/user ls ` offers scopes. Free-form arguments
show no fallback wall of syntax; use `/man` for usage and permission details.
All matching suggestions remain available in a scrollable list. Up/Down selects
a match, Tab completes it, and repeated Tab cycles argument matches. Choosing a command or subcommand
advances to its next level. Shift+Tab moves
focus backward. Completion replaces the token at the cursor and preserves
following text. Command arguments suggest known users, rooms, scopes, permissions,
retained message IDs/reactions, and bot subcommands. New names, passwords, bot
token IDs remain free-form.

Connected bots advertise their own message commands through Bot API v2. Type
`@BOT /` to see that bot's commands in the current conversation. Structured
subcommands complete one level at a time: `@SimpleBot /config ` offers `get` and `set`; choosing a mode shows its arguments.
These messages are delivered to the bot's handler. The browser uses cached
metadata and makes no request while you type. See [Bots](bots.md#command-discovery).
The transcript displays the mention followed by the complete command and
arguments as literal code, including when Markdown is enabled. The invocation
is an ordinary room message visible to all authorized readers.

Settings opens Account with `/user rename` and `/user passwd` forms. Appearance controls
light/dark/system/custom palettes, fonts, chat text (14–24px), and UI text
(12–18px); preferences sync across devices through the account metadata root. Reset restores defaults. Theme
applies before rendering. Custom lets you tune the surface, accent, sidebar,
text tone, and border strength. The PWA title bar uses the resolved sidebar color.
Preferences provides Enable Markdown (the same sending preference as
`/markdown on|off`) and Enable LaTeX math. Markdown defaults to enabled.
Both sync across devices.
The Markdown checkbox affects future messages; each stored message retains
its existing format. The LaTeX checkbox immediately changes how Markdown
messages are displayed, including history, without changing plain-text messages.

Preferences also provides Show name colors, Show message color bars and Show name
borders. Name colors and message color bars default to enabled. Name borders
default to disabled. These preferences sync independently across devices. Enabling
name colors requests profile colors for snapshots, live updates and history.
Choose a global color or a room override in Appearance. Apply waits for confirmation.
Failures show an inline error and retain the selected color for retry. Failed avatar uploads similarly
retain the selected image and crop. The original reply quote bar remains visible
regardless of the optional message side bars. When message bars are enabled,
the Bar opacity slider in Appearance adjusts only the bar from 0–100% and
defaults to 50%. The slider syncs across devices. Author text and the reply quote
bar retain their normal colors.
When enabled, the message bar spans
the full message content, with the reply quote inset inside it. Consecutive
messages from the same author and conversation in the same minute share a
continuous bar; a new minute, author, date, local command output or unread divider
starts a new line. With bars off, the existing five-minute header grouping remains. Scope and color
menus use themed surfaces and short transitions that respect reduced motion.
Name badges use a subdued border and surface tint; custom palettes derive name
shades against their own surfaces for readable text.

Navigation remembers its open or closed state in this browser across refreshes.
The menu button moves to the right of the logo and becomes an X while navigation
is open. AutoAnimate gives
opening and closing a short transition, respecting reduced-motion preferences.
Live messages rise into the conversation while existing messages move up;
retractions fade away while surrounding messages slide into place. Edits fade
in their updated text and smoothly reposition neighboring rows. These short
180 ms ease-out transitions match the inline editor, respect reduced motion,
and preserve the reading position when browsing older history. Loading history
and switching conversations do not replay message animations.
The message input stays centered in the conversation pane and stops widening
on large windows. It grows and shrinks with wrapped text and new lines, up to
240px or 40% of the viewport height; longer drafts scroll inside the input with
the scrollbar hidden. The online count opens a short animated dropdown; click
outside or press Escape to close it.

## Bot management

Lifecycle and credential subcommands require global admins, su or stdin.

```text
/bot ls [#room|@global]
/bot new <bot name> [#room|@global]
/bot info <bot name> [#room|@global]
/bot owner <bot name> <user name>
/bot rm <bot name> @global
/bot token new <bot name> <label>
/bot token ls <bot name>
/bot token rm <credential id>
/bot token rm <bot name> <credential id>
```

Scope defaults to the selected room; Console/stdin default to `@global`; private
views require an explicit room or `@global`. Creation grants a safe participant
set without settings/retraction privileges. Deletion removes the account, every
issuer/worker credential and retry receipt; `/room kick` removes only membership.
Tab completion offers registered bots for bot targets and accounts for a new owner.

`token new` returns an issuer secret once. It can obtain expiring worker
tokens through `POST /api/bot/credentials` and clear all of them with
`DELETE /api/bot/credentials`. Issuance checks requested scopes and
operations against current account permissions. `token ls` returns a JSON array with kind, ID, label,
creation/expiry times and scopes; `token rm` revokes either kind. Token management
requires `x:bot.credentials` and respects protected-su targets. Use `/man bot` or
[Bots](bots.md) for the full contract. Workers expose configuration through their
advertised chat commands, such as `@helper /config get`; they enforce owner/admin
policy. `/bot` does not launch agents.

## Markdown messages

In the web composer, `/markdown on` formats future room messages, private
messages (`/tell`) and replies with Markdown. `/markdown off` restores plain
text. Markdown is enabled by default. `/man markdown` explains the feature, and
completion suggests `on` and `off`. The preference syncs across devices.
Each message retains its chosen format for recipients
and history, independently of later toggle changes. Supported formatting includes
bold, italic, strikethrough, headings, lists, quotes, code, tables and links.
Enable LaTeX math in Settings → Preferences to render inline `$...$` / `\(...\)`
and display `$$...$$` / `\[...\]` equations with KaTeX, including fractions,
integrals, sums and matrices. It defaults off, works without HTML or scripts,
and leaves code spans/blocks literal. Invalid math displays a readable fallback.
This supports LaTeX math notation rather than full LaTeX documents.
Markdown images and GIFs use `![alt](url)` and render without a separate opt-in.
Only absolute HTTP/HTTPS URLs, canonical root-relative attachment paths, and base64 raster images (PNG, JPEG, GIF, WebP,
AVIF, BMP) are allowed. Rejected URLs display the alt text. Images are lazy,
use `no-referrer`, and fit the message width. Remote hosts still receive the
viewer's IP address when an image loads.

HTML displays as text when Settings → Security → **Allow HTML** is off.
This single option defaults off and is saved in this browser as
`commonroom-markdown-html`. It offers a per-message Render HTML button for all
HTML, CSS and JavaScript, including passive markup. Every preview uses the same
`markdown-frame.html` opaque-origin sandbox and requires an explicit click.
In mixed messages, surrounding Markdown renders normally; only HTML portions
appear in compact Show text / Render HTML covers. Adjacent HTML, CSS and scripts
share a single preview. Each portion has an independent rendering choice. Show text toggles a
scrollable source panel capped at 400px; selecting it again folds the panel.
With Allow HTML off, the bounded source panel appears directly. Panel transitions
respect reduced-motion preferences. Show text also switches a rendered preview
back to its source. Editing the message resets every portion’s choice.

Full HTML documents preserve indentation instead of becoming Markdown code.
Fences, inline code, autolinks and Markdown images do not trigger HTML previews.
Code previews allow inline CSS/JavaScript and data images/media/fonts, but block
external dependencies/network fetches, forms, popups, parent access and top
navigation. Preview code cannot read chat storage, cookies or the parent DOM.
Choices survive virtual scrolling within the current bounded conversation window;
edits, changing Allow HTML, leaving the conversation, eviction and refresh
reset them. A remounted frame restarts the app/game using the cached frame shell.
Failed loads keep source visible and provide a status. These preferences do not
change stored messages or other recipients. The basic renderer and optional HTML,
TeX, KaTeX and frame dependencies load only when their rendering path is needed.

## Editing messages

`/edit message-id message` updates a retained room or private message.
It requires the `/edit` command grant, `r:message.read`, and
`w:message.edit.own` for your own messages or `w:message.edit.any` for any
author, on the selected conversation. Ordinary room members and
private participants receive editing rights through their participant bundle.
Explicit grants, including bot grants, must include editing separately.
Ordinary admins and room owners do not receive edit-any by default. Superusers
and the stdin console have edit-any; other accounts need explicit scoped grants.

The Edit button appears between Reply and Delete on messages you have permission to edit. The
inline editor offers Save and Cancel; Escape cancels. Failed saves retain the
draft for retry. The editor fits its full text and grows or shrinks as you type
or resize the view. Edits support nonempty text of at most 4,000 Unicode characters.
They preserve message identity, original time, sequence, Markdown format,
reactions, and existing reply quotes, and recalculate mentions. An `edited`
boolean marks edited messages; absent values default to false. Changes persist
and are broadcast only to authorized conversation readers. Editing does not
create a new message or advance read cursors.

Saving unchanged text behaves like Cancel: it does not send an edit or add an
edited marker. Existing edited markers from earlier changes remain. Direct
`/edit` commands with unchanged text also leave storage and revisions unchanged.

`/bot owner BOT USER` assigns bot ownership by stable account identity; `/bot info`
shows it. These remain server management commands. A bot may define its own
`@BOT /command` controls and restrict them to its owner/administrators. simpleBot's
configuration/diagnostic controls use that policy and are hidden from other
users' completion. The model instead receives native server commands allowed by
the bot account's grants.

When the optional SimpleBot demo is installed, regular members can use `@SimpleBot /help` and `@SimpleBot /ping` without a model call. Its owners/admins can use `@SimpleBot /config get` to list all settings
(secrets redacted), `/config set key "value"` to apply a quoted value immediately,
and `@SimpleBot /reload` to validate and load file edits. `prompt` configures
personality and user preferences as a separate user message; the system prompt
remains fixed in code. These are worker controls; `/bot` remains server management.

SimpleBot optionally supports autonomous group participation. An owner/admin can
use `@SimpleBot /config set autonomous "true"` to consider unmentioned room
messages in fixed three-second batches. Mentions can accelerate a batch; model continuations
and tool completions can trigger further ticks without another mention. Rooms
and DMs share the event-driven tick loop documented in
[SimpleBot](../simpleBot/README.md#async-event-loop-and-model-ticks). Related questions can share one plain
message; independent questions can receive separate targeted replies in one
turn, or the bot can stay silent. This changes worker behavior within existing
server grants. Set `autonomous` to `"false"` to restore mention-only room input.
`model.maxToolCalls` defaults to 32 (range 1–128); explicitly update older saved
limits with `@SimpleBot /config set model.maxToolCalls "32"`.

Media sizes and account quotas use metadata. `k`, `m`, `g` mean powers of
1024 (case-insensitive): `512k`, `25m`, `1g`. Config media size/quota fields
use the same string notation. `/user get` lists effective media limits even
when no override is stored; global custom metadata requires account read authority.

Room members can upload by default. Owners can block a member's uploads with
`/revoke user #room w:media.upload`, and restore them with `/grant user #room w:media.upload`. This room restriction overrides upload grants there (except su),
while leaving text and read permissions unchanged.

## Command output formatting

All command replies use the same Markdown display, independently of the message
Markdown preference. Help groups commands by category and lists each full
subcommand on its own line. Manuals support headings, nested and numbered lists,
tables, emphasis, links and language-labelled code fences.

User/room lists and bot details receive headings and readable lists. Configuration appears as formatted JSON; user
metadata appears as per-user scope sections with value/source lists; history and credentials
remain literal code blocks. Errors and ordinary acknowledgements preserve their
text without interpreting user-provided Markdown. HTML stays text, images do not
load, and command output never opens an HTML or attachment preview. Code blocks
and tables scroll within the output on narrow screens; inline syntax wraps.

Only presentation changes for structured results: wire-level JSON, history and
credential text remain intact for API consumers and copy/paste.

List headings identify their scope: `/user ls #support` starts with **Users in
#support**; `/user ls` uses the originating room, and global lists say
**Users globally**. Metadata headings identify the target users and scope.
Manual explanations use short Markdown bullets under headings, with separate
syntax/example code blocks. Errors use the public `/user` and `/room` syntax.

Scope defaults apply to user lists/metadata, bot new/list/info,
permissions and history. Cleanup requires an explicit scope, including in
Console, rooms and private views. Room discovery, account lifecycle, bot credentials and
server configuration remain inherently global operations. Room membership
commands use the selected room and require a named room in Console/private views.

`/user set bob media.user_quota 1g` updates global account quota when scope is
omitted; explicit room scopes cannot hold account-wide quota. For bulk quota
updates, `@all` still selects members of the current room (all accounts in
Console). Only su can execute these metadata updates.

Cleanup limits use `/user set who history.clean_min_age value [scope]` (su only).
`0` disables cleanup, `-1` removes the age restriction, and positive durations
(`7d`, `30d`) set the minimum age of deletable messages. Room overrides win over
global values. Missing values derive from current roles: admin/su `-1`, ordinary
users `0`, and room owners `-1` in their own room. Private cleanup uses the global
value. The wire result retains `role` as the source of a derived default; the UI labels
room values supplied outside the displayed section as `inherited`; global
entries have no hint.

`/clean -1 #support` explicitly wipes all history in that scope. Both age and
scope remain required. Su and authorized `/sudo` bypass command/action grants
and cleanup metadata limits. Other callers need both grants and an allowing
metadata limit. Bulk cleanup authorizes every target and its limit before deleting.
`/grant` and `/revoke` accept no limit arguments.

`/user reset bob media.max_size #support` removes that room override and restores
inheritance. `/user reset bob @all #support` clears every override in that room
branch; `/user reset bob @all @global` clears the global root except for
user-owned `preferences.*` values. Other branches
remain unchanged. `@all` may also select users, as in
`/user reset @all @all #support`. Metadata resets are su-only, use the same scope
and bulk selection rules as `/user set`, and prune empty branches. Account-wide
quota reset defaults to `@global` even from a room. Explicit `preferences.*`
set/reset commands are rejected for every actor, including su and the console;
only the signed-in user can change their preferences through Settings.

Password reset uses `/user reset bob password new-password`; it targets one
account, accepts no scope, and retains `x:account.password.reset` authorization.
The literal `password` selector separates credential resets from metadata resets.
Password changes keep the existing session-revocation and post-hash rechecks.

## Avatar settings

Settings → Account shows your round avatar, name and groups. Click the avatar
(or the plus placeholder) for Upload, Set URL and Remove. HTTPS image URLs such
as Gravatar work without object storage. Upload accepts PNG, JPEG or WebP up to
20 MiB/40 megapixels; position and zoom the circular preview, then confirm. The
browser crops the selected square into an image up to 1080×1080 and encodes WebP
at 0.92 quality with a PNG fallback. It reduces dimensions as needed to fit the
2 MiB upload cap. Crop controls use a working image bounded to 2160 pixels on
its longest side. Changing Settings tabs
preserves the crop and an ongoing upload; closing Settings cancels the upload.
Confirm shows a local preview while upload completes, with a Cancel upload action.
Canceling the crop leaves the existing avatar unchanged. Avatars appear next
to chat authors and sidebar names after loading successfully, retaining the last
loaded frame while its replacement loads.

Settings → Security → **Load external avatars** defaults off and is saved in this
browser. When off, users with URL avatars show no avatar and make no image request;
managed uploads remain visible. Enabling it lets external image hosts receive your
IP address and serve images without the managed upload size limit. Turning it off
immediately hides URL avatars across the current page.

Bot credential dates render in the browser’s local timezone. `/bot token rm`
completion shows the bot name, credential label and kind, and inserts its ID.
The bot-qualified form remains available. Token IDs/labels are included in
completion only for credentials the current viewer is authorized to manage;
secrets and digests are never included. Explicit bot room scopes require `#`.

The [generated command reference](command-reference.md) uses the same catalogue as
`/help` and `/man` usage. Regenerate it with
`rtk proxy python3 auto/command-reference.py`; `--check` verifies it without writing
or opening chat data. `auto/check.sh` checks it before packaging.
