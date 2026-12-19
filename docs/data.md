# Data

SQLite is the default backend. Select `database.backend=postgres` in `config.json`
and provide its URL through `CHAT_DATABASE_URL` to use PostgreSQL;
see [PostgreSQL](postgresql.md) for startup, the verified offline SQLite transfer
command, and PostgreSQL backups. The file layout and copy-folder procedures below
describe SQLite deployments. PostgreSQL deployments still keep local configuration
and worker files, but chat accounts/history live in PostgreSQL.

## Database compatibility

SQLite uses **v22**. New databases initialize as v22 on server startup. Existing
databases with any other schema version, including unversioned databases with
tables, are rejected before journal, schema, or data changes.

PostgreSQL is unpublished and uses its own **v1** schema marker. Fixes are folded
directly into this unused format. Empty targets initialize transactionally with
all current indexes and statement-level deletion retention. Existing targets must
match current v1; historical WIP versions have no upgrade path and unsupported
schema markers are rejected unchanged. HEAD SQLite v22 transfers read-only
into current PostgreSQL v1.

The offline SQLite-to-PostgreSQL transfer is always maintained from **HEAD SQLite
to current PostgreSQL**. It opens SQLite read-only, checks its HEAD schema marker,
verifies all copied/derived table data, preserves source bytes, and commits the
new PostgreSQL schema and data together. It never upgrades or rewrites SQLite.
See [PostgreSQL](postgresql.md) for the command and backup procedures.

Startup reconstructs retention when the entire derived table is empty after a
data-only restore. PostgreSQL runs this offline rebuild without the runtime
statement deadline; the runtime deadline is restored afterward. Partially damaged
restores still require integrity checks and operator repair.

## Database maintenance

```sh
./chatd migrate --data-dir /var/lib/chatd --config /etc/chat/config.json
./chatd check --data-dir /var/lib/chatd --config /etc/chat/config.json
./chatd export --data-dir /var/lib/chatd --config /etc/chat/config.json /path/to/backup
```

All three commands read the configuration file selected by `--config` (or `CHAT_CONFIG`,
defaulting to `<data-dir>/config.json`). Without `--data-dir`, they use `CHAT_DATA`, then
`data/`. PostgreSQL connections use `CHAT_DATABASE_URL`.

`chatd migrate` validates the existing schema. SQLite v22 and PostgreSQL v1 have
no pending schema migrations, so it reports that the schema is current and
exits without initializing or changing the database. Unsupported schemas fail.

Stop the server before running `chatd check`. It reads a consistent snapshot
under the same ownership locks used by the server, validates schema and stored
metadata, and checks retained message records, the global message counter, read cursors,
and retention summaries. SQLite also runs its native integrity and foreign-key checks.
PostgreSQL checks application data. A failed check exits with a nonzero status
and leaves the database unchanged.

Stop the server before running `chatd export [DIRECTORY]`. It acquires the data
folder lock, validates the SQLite snapshot, and writes `config.json` plus a
compacted single-file `chat.sqlite` (`VACUUM INTO`) into an empty destination
directory (or a timestamped `chatd-export-YYYYMMDD-HHMMSS` folder when omitted),
matching the self-contained `data/` layout so backups can be inspected with
`chatd check --data-dir` or started directly with `chatd --data-dir`. PostgreSQL
deployments should back up the database with `pg_dump` alongside `config.json`.
For cross-backend copies, see
[`chatd transfer`](postgresql.md#transfer-an-existing-head-sqlite-database).

Session keys are domain-separated Blake2s digests. Root-path production sessions
use `__Host-chat_session` cookies. Color capabilities are direct room grants;
revoked grants stay revoked across restart and rename.

Authentication events retain the most recent 2,048 verified login outcomes and
recognized logouts (including expired stored sessions), including time, canonical client IP when available and valid
username. They contain no password, token or request body. Session creation and
logout commit atomically with their event. Throttled requests and malformed
credentials do not create authentication events.

Bot command receipts for `/system` reports include an optional authority marker
inside their existing JSON result. Replaying or retrieving these reports checks
the caller's current su or explicitly used sudo authority. This adds no tables or
schema version change; ordinary receipts retain their existing format.

Back up the entire data folder and object store with the server stopped. Tests
use isolated temporary data and never modify working `data/`.

## Move to another machine

1. Stop the old server and any reference agent using its data folder with Ctrl + C
   or SIGTERM. Wait for them to exit.
2. Copy the **entire `data/` folder** to the new machine, preserving it privately.
3. Place a compatible `chatd` binary built for that machine's OS/architecture
   beside `data/`. Start it from that directory with `rtk proxy ./chatd`.
4. Deploy the matching UI `dist/` folder to Nginx (extract `ui.tar.xz`) and
   configure static serving plus API/WebSocket proxying as described in
   [Deployment](deployment.md). Route the same public HTTPS hostname to the new
   machine and keep the proxy configuration equivalent. If the hostname changes, set `CHAT_ORIGIN` on
   the next start; browser cookies are tied to the original hostname.

```text
service/
├── chatd                 # destination-platform backend binary
└── data/
    ├── config.json      # listener, public origin, production mode
    ├── chat.sqlite      # accounts, password hashes, rooms, memberships,
    │                    # messages, read positions, bot retry receipts, login sessions
    ├── chat.lock        # exclusive OS lock; safe to move after shutdown
    └── bot-agent-state.json # optional reference-agent checkpoint/outbox
```

SQLite may also have `chat.sqlite-wal` and `chat.sqlite-shm`. Stop the server
before copying the whole folder so the files reflect the same point in time. The stored format uses
portable SQLite and JSON, with no machine-specific paths or secrets outside
the data folder. Only one process can use a folder at once. This binary opens the v22 schema. Browser login sessions keep their stored expiry across
restart and moving the folder. Accounts, roles, memberships, message timestamps and
IDs remain the same. Proxy certificates, DNS, and OS-specific binaries are
deployment infrastructure and must be supplied on the destination.

On Unix, startup restricts the data directory to its owner (`0700`). This
folder contains private messages and active session credentials; keep
backups private as well.

Account renames use the reverse name index. Account state and renamed account/private read cursor keys commit in one transaction; failed writes preserve the original name and cursors.

Room renames retain the existing metadata layout. Room metadata and every name-based read cursor move
in one transaction. Stable room IDs keep history, ownership and scoped grants
attached to the renamed room. Failed writes preserve the old name, revision,
audit and cursors. Destination names do not inherit orphaned read positions.

## Storage layout and costs

Room deletion removes that room's read-position rows in the metadata transaction.
Cached cursors are cleared only after commit; failed writes preserve both room
state and read positions. Recreating the room name starts without old cursors.
This cleanup uses the existing tables and does not change the database schema.

`entities` stores one account, session, room metadata, or private-conversation
metadata per row. `messages` is keyed by stable conversation ID and sequence;
`reactions` stores individual reaction memberships and cascades when a message is
deleted. The small `state` row contains policy and bot metadata, and `counters` contains
the global sequence. Room/private revisions are separate columns, so a send does
not serialize memberships or policy. Composite tables use `WITHOUT ROWID` to avoid
a redundant row index; cursor cleanup also has a conversation index.

The current schema includes message-ID, author/sequence, time, global sequence and conversation-ID indexes.

Sends/replies insert one message, prune beyond the configured per-conversation retention, and update counter/revision atomically. A reaction changes membership rows and one revision. SQL range lookups use the conversation/sequence primary key. Cached pages are keyed by stable conversation identity, revision and range, so reaction/cleanup/user rename changes cannot reuse stale content.

Startup loads metadata and read positions only. Bodies and reactions are loaded in pages of at most 100. SQLite has one writer and two to four readers using WAL; concurrent history reads do not hold the engine writer lock. Cache eviction has no persistence effect. Server pages default to 1,000 entries per conversation, 10,000 total, and 32 MiB of conservative payload accounting. `server.cache.history` tunes the global message and byte budgets on either backend; SQLite page caches and response copies are additional memory. PostgreSQL sizes message/reaction payloads before fetching a bounded page prefix; a single oversized imported message remains allowed for pagination progress. See [PostgreSQL](postgresql.md#runtime-and-backups) for pool, cache and diagnostic settings.

Account rename/deletion reads only indexed references in batches of at most 100 message records inside the atomic transaction with session/cursor changes. Cleanup and retention pruning are transactional and may process many disk rows without cloning all history in memory. Administrative rollback retains only resolved entity keys, excluding transient message bodies. Creation and rename include destination keys so rollback also removes tentative inserts. Cleanup counting batches authorized IDs against
the timestamp expression index. See [Storage benchmarks](storage-benchmarks.md)
for reproducible measurement procedures and their limits.

Message JSON may include a boolean `markdown` field. Missing fields default to
false, preserving plain-text rendering for existing messages. This additive JSON
field does not change the SQLite schema or require a migration.

Message JSON may include an `edited` boolean. Missing values default to false.
This additive field uses the existing message storage. Edits update the
message payload and conversation revision in one transaction; failed writes
roll back both. Existing reply quotes retain the text and original sequence
captured when replying; quotes saved before the sequence field decode it as
zero (unknown) without a migration.

## Bot retry receipts

`bot_receipts` stores the stable bot account ID, caller key, request digest,
stable conversation ID, resulting sequence and original send time. It contains
no credential or copied message text. Inserts share the message transaction.
Receipts survive restart, account/room rename and credential rotation. Account
deletion clears its receipts atomically with the other account data. Removing a
message leaves its receipt intact until expiry so a retry cannot recreate it.

A receipt is usable for 24 hours. New keyed sends remove expired rows; each
account admits at most 4,096 live rows, rejecting capacity exhaustion rather than
evicting a still-valid key. These are disk records, not startup-loaded history.
See [Bots](bots.md#retries-and-history) for replay, access and expiry semantics.
The reference agent's checkpoint/outbox defaults to `data/bot-agent-state.json`
(under `CHAT_DATA` when set), alongside the server files. `BOT_STATE` overrides
its path. The agent owns this file independently; the server does not read or
modify it. A separately deployed agent keeps its own local data folder.

Bot credential JSON requires `kind` (`issuer` or `worker`). Operator-issued
issuer credentials have null conversation/operation scopes and can only issue
or clear workers. Workers require explicit operations and expiry. Their
conversation scope is an array or null for account-wide delegation. SQLite v22 and PostgreSQL v1 use
this credential format. SQLite
v22-to-PostgreSQL v1 transfer preserves both kinds and their metadata unchanged.
The operation set includes `media_upload`, `profile` and `create`; older binaries
may reject these operations and cannot read the new required credential kind.

Bot command catalogues are transient socket-owned metadata. They are not stored
in SQLite or bot checkpoints, disappear on disconnect/restart, and are queried
again from the worker. Command discovery itself requires no schema migration.

Bot registrations may include `owner_id` in their existing JSON metadata. Missing
values mean administrator control, so the ownership metadata needs no separate
SQLite migration. Stable IDs preserve ownership through renames; account deletion
clears owned bot references transactionally. Worker task checkpoints may include
private-command markers and native command intent/results; pending uncertain
effects are retained. Keyed pending commands are resolved/retried within the
receipt window; legacy unkeyed or expired effects require inspection.

## Command retry receipts

`bot_command_receipts` stores account ID, request key/digest, creation time and
serialized command outcome. The command's nested storage savepoints and this
receipt share one outer transaction. Failed receipt writes roll back command
metadata, messages, cursors and compiled in-memory authority. Receipts are not
loaded as startup history; lookups use the account/key primary key. Per-account
entry/byte limits and 24-hour expiry bound storage. See [Bots](bots.md) for retry
and authenticated status semantics. These outcomes may include private text.

## External worker state

This release exposes Bot API v2 on shared browser paths with the
`Bot-Api-Version: 2` header. A separately deployed worker keeps its own
credentials, Deno KV data and workspace with that installation. The CommonRoom database upgrade does not
read or convert those files. Back them up with the worker stopped and maintain
the worker independently of the bundled server and web release.

## Metadata durability

Metadata commands persist only changed entities and removed identities. Retraction
and cleanup delete affected message rows, update affected conversation revisions,
and append their audit record in one savepoint. Explicit cleanup keeps reply quote
text, as before; retraction scrubs it through the reply-target index. Native bot
command receipts still enclose the complete effect; rollback reloads authoritative
metadata/cursors only after failure rather than pre-cloning them on every request.
Expired sessions are filtered at startup and removed from disk during login.

## Media objects

`media` stores pending/ready object metadata and stable account/conversation IDs.
`message_media` references `(conversation,sequence)` and cascades on message
deletion. References are reconciled in each message transaction, including edits;
failed writes roll back both. Media metadata stays in SQLite, bytes in a private
S3-compatible bucket. Back up and restore **both** together when uploads are enabled.
See [Media uploads](media-uploads.md) for lifecycle, cleanup and deployment.

Room media-upload restrictions are stored by stable account/room IDs in policy
JSON's defaulted `media_revocations` map. Existing room user/admin assignments gain
default uploads at policy compilation. Restrictions commit with audit/revision
updates, survive renames and owner transfers, and are removed on account/room
deletion. This additive JSON field requires no SQL schema change.

Media cleanup uses partial/covering indexes, retry timestamps and a reference
removal trigger. SQL ready/expiry/deletion columns are authoritative when loading.

Library assets use `media.conversation='@library'` and permanent object keys.
`library_owners` and `library_entries` are independent unique `(account_id,media_id)`
relationships; account IDs survive rename. Saved entries have an indexed,
account-local position: uploads and saves append at the end; manual moves update
the affected ranks transactionally without changing ownership or quota, and
pagination uses that position rather than the random media ID. This is part of
the current draft schema in place; it adds no version or migration path.
Verified upload completion creates the
initial owner and saved entry atomically. Ownership-aware account usage combines
ordinary media reservations with every available library ownership's full size;
final-release refunds do not wait for object deletion. `library_recents` holds
bounded distinct IDs and grants neither access nor retention. Its `used` integer
is an account-local increasing order, assigned inside the message transaction;
it is not a wall-clock timestamp. New uses advance past existing values, including
legacy second timestamps, so tied timestamps or clock changes cannot evict the
newest use. This needs no schema change: SQLite remains v22 and PostgreSQL remains v1. The read-only SQLite-to-PostgreSQL
transfer preserves these values exactly.

Final release and global administrative removal durably set the media deletion
state before cleanup; neither saved entries nor message references can revive it.
Saved unavailable entries and retained messages keep metadata for placeholders.
Ownership protects available assets from orphan cleanup even with no messages or
picker entry. Account deletion releases ownerships and removes private library
rows in batches inside the account transaction. Assets with remaining owners stay
available. Cleanup counters in `library_storage` are derived transactionally by
backend media triggers; a partial index supplies the oldest pending deletion.
The offline transfer copies all library relationships and verifies the rebuilt
counter alongside the other tables.

## Account metadata

Each account entity stores `metadata`, a map from `@global` or stable room ID to
a bounded string map. This is a two-level override tree, not a recursively nested
room hierarchy: `@global` is the root, stable room IDs identify sparse branches.
Only explicit values are persisted; reads resolve room → global → configuration
without copying inherited/default values into a branch. Account-wide quota is
root-only. No schema change is needed for this read projection.
Rename keeps it on the same stable identity; room deletion
removes that room's entries from every account in the same transaction as room
deletion. Account deletion removes the complete map. Empty branches are removed
on unset; reusing a room name creates a new ID and inherits no deleted overrides.
Metadata updates save changed accounts and audit entries atomically. Other values are
never included in public snapshots; the global avatar link, scoped display names and opt-in colors are public profile projections. User media limits are independent of grants;
`/user get` and `/user set` enforce current access on every selected account.

Display names use `metadata["@global"]["displayname"]` for the optional global
default and `metadata[room_id]["displayname"]` for room overrides. No schema
migration is needed. Missing values inherit global → username, duplicates are
allowed, and renames preserve overrides with the stable account. Room deletion
prunes its overrides using the existing metadata transaction.


Message mutation bodies are owned transient rows outside room/private metadata.
The message transaction writes the row, reference changes, counter, retention and
revision together. New attachment-free messages skip reference-table reads;
identity rewrites and edits with unchanged attachment IDs skip reconciliation.
Reactions persist one explicit membership delta without cloning/diffing a full
reaction map; edit rollback coordinates retain only the previous attachment IDs.
Changed reference sets insert/delete only their differences. Startup and failed
command recovery share authoritative metadata/cursor loaders.

General metadata mutation requires su at execution time; self-service profile values and scoped color/displayname writes follow their own ownership/grant checks. Global admin group bundles
provide only metadata read access; stored direct write flags cannot override the
su check. This authorization check does not rewrite stored metadata values.

`history.clean_min_age` is a typed cleanup limit: `0` disables cleanup, `-1`
is unrestricted, and positive values store minimum message age in seconds.
Room overrides precede global values. Missing values derive from live roles:
admin and su default to `-1`, users to `0`, and room owners to `-1` in their room.
Private cleanup uses the global root. Role defaults are never persisted, so role
revocation and ownership transfer cannot leave stale unlimited values behind.
Su and authorized sudo bypass cleanup permissions and metadata limits.

## User preferences

Pinned chats use private root preferences `pinned.<stable conversation ID>`.
A nonnegative safe integer records pin order; `false` records an explicit unpin.
Writes to pin a chat require current read access. Up to 2,048 pin entries are
retained per account, independently of notification settings and ordinary metadata.
Pinning and unpinning patch the affected conversation. A reorder saves the new
pin ranks together. Both sync through the existing same-account snapshots.
Stable IDs preserve pins across renames and prevent name reuse from inheriting a
pin. No database migration is needed.
Pins sync by stable conversation identity. Mark-as-unread flags remain browser-local.


Account-wide settings use `metadata["@global"]["preferences.<key>"]` string
values in the existing account JSON. No SQL layout or schema version changes are
required: SQLite remains v22 and unpublished PostgreSQL remains v1. Existing
accounts begin with these keys absent. Absent values remain unset until a device
logs in. That login atomically fills missing fixed settings with defaults or values cached for the same account. Later logins pull established server values.
Concurrent initializations never overwrite an already-set value.

Recognized keys are `theme`, `palette.base`, `palette.accent`, `palette.sidebar`,
`palette.text_tone`, `palette.border_strength`, `font.chat`,
`font.ui`, `markdown`, `latex`, `name_colors`, `message_bars`,
`message_bar_opacity`, `message_preview_height`, `name_borders`, `allow_html`,
`external_avatars`, `notifications_muted`, `notification_exclude_bots`,
`notification_exclude_bot_mentions`, and `bot_status`. Boolean values are
`true`/`false`, with bot status and both bot filters enabled when unset. Custom palette seeds are
six-digit hex colors. The sidebar accepts a six-digit hex color or `auto`
(default). Text tone and border strength range from 0 to 100 and default to 50.
The theme is `system`, `light`, `dark`, or `custom`. Chat fonts
range from 14–24, UI fonts from 12–18, and bar opacity from 0–100. These fixed,
validated keys have a separate bound from the existing 32 other keys per scope.
Message preview height ranges from 256–1024px (default 256); 1024 disables
folding entirely. Preferences exposes it in 64px steps.
Room overrides are rejected. Only the viewer's preferences appear in browser
snapshots; they do not enter other users' profile directories or bot snapshots.

`notification.<conversation ID>` and `notification.global` hold bounded
notification rules. An absent rule falls back to the global rule or to the
default of incoming private messages, direct and room-wide mentions, and
replies to you. The individual boolean preferences
`notification_default_direct`, `notification_default_mentions_me`,
`notification_default_mentions_all`, and `notification_default_replies` disable
their respective default matchers when set to `false`. These keys and the two
bot filter keys accept an optional `.<conversation ID>` suffix for conversation
overrides. Unset conversation options inherit the global values. Existing
open-tab mute preferences also suppress background
alerts until the user changes the account mute setting. New conversation overrides require read access. Rule settings
are bounded to 2,048 per account. Web
Push subscriptions are optional fields in browser session records, so an
expired or revoked session no longer receives push. Subscription endpoints and
keys are absent from account preferences and snapshots.

Users can patch or unset their own preferences through the dedicated browser API.
General metadata commands cannot set or reset `preferences.*`, including for su
and the console. Whole-root metadata resets preserve these keys. Only the
authenticated account itself can use the preferences API. Unsetting removes the key;
the next login can seed it again. Normal updates preserve other keys and commit
before notifying that account's connected devices. Browser notification permission,
command aliases, navigation state and transient drafts remain device-local.

## Name colors

The optional `color` metadata key names one of 16 fixed palette colors. `@global` holds the
account's default; a stable room ID branch overrides it in that room. Private conversations
use the global value. Writers reject other values, and the key is rejected in private branches. Like
other metadata, colors follow renames and are removed with their room or account. These values
use existing account JSON without layout changes. Policy capabilities use the current v22 schema.

## Avatars

The optional `metadata["@global"]["avatar"]` is an HTTPS image URL or a canonical
`/api/avatars/<id>/file` link. Only this profile key has a self-service HTTP writer;
ordinary metadata mutations still require su. The writer preserves other metadata
and rolls back failed persistence. These values use existing account JSON and
media rows, so color values need no layout change; policy capabilities use the current v22 schema.

Uploaded avatars use media records with conversation `@avatar` and permanent
retention. Immutable file bytes live at `avatars/<stable-account-id>/<upload-id>`
in private S3. Metadata references protect them during startup/daily cleanup. Each cleanup SQL
statement builds one uncorrelated, non-null reference list, avoiding a per-media-row
account JSON scan without changing schema v22. Disabled accounts intentionally keep
those references so their avatar returns on re-enable; their images are unreadable
while disabled. Replacing/removing the avatar or deleting its account releases the
reference.
They count toward existing byte quotas and rate limits; completed avatars do not
consume pending-upload slots. Backups must include the `avatars/` prefix.
