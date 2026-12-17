# Bot API v2

Bot API v2 is the machine contract for external agents. Every bot HTTP request
and WebSocket upgrade selects it with the `Bot-Api-Version: 2` header. Shared chat
operations use the browser HTTP paths and WebSocket delta protocol documented in
[Protocol](protocol.md); bot-only provisioning, native commands, verified source
context, schema and machine object inspection remain under `/api/bot/`. The
[JSON Schema](bot-v2.schema.json) and live contract tests define the API. Workers
must use the documented credential kinds and checkpoint format. Native server
command execution is provided through the authenticated bot-only
`/api/bot/commands` endpoint.

## Identity and provisioning

A bot is an ordinary account with a machine registration. The server owns
identity, grants and chat history; an external worker owns models, tools and
configuration. This keeps the API independent of any agent framework.

Global administrators, su or stdin manage registrations and issuer tokens:

```text
/bot new helper #support
/bot token new helper issuer
/bot info helper #support
/bot token ls helper
/bot token rm helper CREDENTIAL_ID
/bot rm helper @global
```

Creation requires a new name and the creator's account-create, room-invite and
corresponding content/command grants. A selected room supplies the default scope;
Console/stdin default to `@global`; private contexts require an explicit room or `@global`. Use `@global` explicitly from a room
to grant broad room/private content access. Room admins alone cannot provision
or issue credentials. Su accounts remain protected from ordinary admins.

Room defaults grant discover/join/read/member-list/send/react and
`/help`, `/man`, `/whoami`, `/user ls`, `/history`, `/room join`, `/reply`, `/react`.
There is no group assignment, password, private-create or management permission.
These command grants support existing engine authorization; v2 exposes only the
HTTP operations below. `/grant` and `/revoke` adjust access. `/room kick` removes room
participation; `/user disable` suspends tokens; rename preserves stable IDs; account
deletion removes tokens and retry receipts. Name reuse restores no old authority.

Tokens are shown once, hashed at rest and individually revocable, with at most
eight unique labels per account across both credential kinds. `/bot token new`
creates an **issuer** token. It can call `GET /api/bot/credentials/capabilities`
to inspect account-wide worker operations and active slot usage,
`POST /api/bot/credentials` to issue or atomically replace worker tokens,
`DELETE /api/bot/credentials/{id}` to revoke one worker token, and
`DELETE /api/bot/credentials` to clear all worker tokens; it cannot read
chat, change profiles, upload media or open a socket. Keep it with a trusted
plugin supervisor. The supervisor requests a **worker** token:

```http
POST /api/bot/credentials
Authorization: Bearer bot_<issuer-secret>
Bot-Api-Version: 2
Content-Type: application/json

{
  "label": "worker-session-123",
  "expires": 1793206800,
  "conversations": ["CONVERSATION_ID"],
  "operations": ["read", "send", "react", "activity"]
}
```

`expires` is a required future Unix timestamp in seconds, at most 24 hours ahead;
replace the example timestamp before use. A successful HTTP 200 response is:

```json
{"id":"CREDENTIAL_ID","token":"bot_<worker-secret>","expires":1793206800}
```

Use the returned secret as the Bearer credential for worker requests. It is
returned once. Worker tokens cannot issue tokens, including account-wide workers.
All request fields are required. `conversations` is an array of stable IDs or
explicit `null` to delegate the account's live conversation scope. An empty array
grants no chat access. Operations are `read`, `send`, `react`, `read_ack`,
`activity`, `config`, `commands`, `media_upload`, `profile`, `create`, and `library`.
`commands`, `create`, and `library` require `conversations:null`. Library management
requires `read` and `library`. Uploads require `read`, `send`, and `media_upload`,
with `library` additionally required for uploads to `@library`.

Issuance checks current account permissions: every explicitly listed conversation
must support every requested operation. For `null`, each operation must be possible
under the account's current grants somewhere; it does not grant access everywhere.
During use, the worker's operations and scope also intersect live account grants.
Permission revocation therefore applies before token expiry. Own appearance is
self-service through explicit `profile` delegation. Personal library management
is self-service through explicit `library` delegation, subject to the library
service’s normal ownership, quota, source and administrator checks.

A supervisor that owns a single worker session can rotate it atomically by
passing `replace` set to the old worker ID on `POST /api/bot/credentials` (which
frees its slot and label in the same transaction, even at the eight-credential
limit), or revoke one worker with an empty `DELETE /api/bot/credentials/{id}`.
`GET /api/bot/credentials/capabilities` returns
`{"operations":[...],"credentials":{"used":N,"limit":8}}` so supervisors can
intersect desired account-wide operations without trial-and-error requests.

A supervisor that owns all of a bot's worker sessions can clear them at startup
by sending an empty `DELETE /api/bot/credentials` request with the issuer
credential and `Bot-Api-Version: 2`. The response lists the revoked worker IDs:

```json
{"revoked":["CREDENTIAL_ID"]}
```

This includes expired workers and preserves all issuer credentials. Current
worker sessions lose access. A repeat call with no intervening issuance returns
`{"revoked":[]}`. Clearing and issuing a replacement are separate requests, so
supervisors that share a bot must coordinate before clearing its workers.
Issuance already prunes expired workers automatically.

`/api/me` exposes the worker's credential kind, ID, expiry, scope and operations.
Issuer tokens cannot authenticate shared reads or sockets; worker tokens remain
subject to their scopes on every shared path. Revocation and expiry are checked
on requests and sockets; a heartbeat closes an idle expired
socket within 25 seconds. Issuing a credential automatically removes expired
workers for that account, freeing their labels and slots. To rotate before
expiry, use a different label, revoke the old worker with `/bot token rm`, or
clear every worker with `DELETE /api/bot/credentials`.
`/bot token ls` returns metadata, never secrets.
Browser output formats creation and expiry timestamps in local time; the JSON
metadata retains epoch seconds. `/bot token rm ID` locates the authorized bot
automatically, while `/bot token rm BOT ID` remains supported. Tab completion
shows bot names, labels and kinds, then inserts the credential ID. These hints
are filtered by the same account/credential grants and protected-su checks as
revocation and refresh after issuance, rename and revocation.
Deleting the bot removes all issuer and worker credentials and retry receipts.
Credentials persist across restart in SQLite v22 and PostgreSQL v1.
Never log credentials or message bodies.

## HTTP contract

All routes are relative to the configured `base_url`. Each bot request carries
exactly one `Authorization: Bearer bot_...` and exactly one
`Bot-Api-Version: 2` header; cookies alone do not authenticate bots. A missing
version returns `400 missing_version`, a malformed one
`400 invalid_version`, and any other numeric version
`400 unsupported_version`; all use the typed error object and report
`Bot-Api-Version: 2`. Every bot response, including errors, reports the selected
version. The header is also required on the `/ws` upgrade.

Browser-only routes still reject Authorization headers. Registered shared paths
accept either a browser session or a v2 worker, with machine scope applied after
the same handler validates the operation. Use HTTPS/WSS through the configured
proxy. Production always requires the trusted socket-peer IP. Direct HTTP/WS
without a forwarded protocol header requires explicit `direct_bot_http` opt-in
(default false) and a private/loopback trusted peer. Forwarded requests must
indicate HTTPS, including when direct mode is enabled. A browser Origin is
unnecessary. See [Deployment](deployment.md#explicit-direct-bot-http).

| Method and endpoint | Payload / result |
| --- | --- |
| `GET /api/me` | Filtered browser `Snapshot` plus `account`, `credential` and a compact `conversations` summary |
| `GET /api/bot/credentials/capabilities` | Issuer-only; `{operations,credentials:{used,limit}}` for account-wide worker issuance |
| `POST /api/bot/credentials` | `{label,expires,conversations,operations,replace?}`; `{id,token,expires}` (secret shown once) |
| `DELETE /api/bot/credentials/{id}` | No body; revokes one worker credential by ID; `{ok:true}` (issuer credentials cannot be revoked) |
| `DELETE /api/bot/credentials` | No body; revokes every worker credential, including expired ones; `{revoked:[id]}` (issuer credentials are retained) |
| `POST /api/bot/conversations` | `{kind:"room",name}` or `{kind:"direct",username}`; `{conversation_id}` |
| `GET /api/bot/commands` | Native server command catalogue under the bot account’s grants. Add `?conversation_id=ID` for a room or direct chat. |
| `POST /api/bot/commands` | `{command,conversation_id?}` plus required `Idempotency-Key`. Returns `{result,replayed,expires}`. |
| `GET /api/bot/commands/receipts/KEY` | `{state:"not_found"}` or saved `{state:"succeeded"\|"failed",result,error,created,expires}` |
| `GET /api/bot/message-context?conversation_id=ID&message_id=ID` | Verified source author, roles, inspectable permissions and bot ownership facts |
| `GET /api/history?conversation_id=ID` | Shared `HistoryResponse` with `conversation_id`, messages, `content_revision` and cursors |
| `POST /api/messages` | `MessageRequest` plus required `Idempotency-Key`; `SendResponse` |
| `POST /api/read` | `{conversation_id,through,acknowledge_shared_unread:true}`; `{ok:true}` |
| `PUT /api/reactions` | `{conversation_id,message_id,reaction,active}`; `{ok:true}` |
| `GET /ws?delta=1&resume=TOKEN` | Shared browser snapshot, deltas, resume and bot control frames |
| `GET /api/bot/schema` | The published JSON Schema |

Omit `conversation_id` for global command scope. A global catalogue returns
`conversation_id: null`, and execution accepts either an omitted or null ID.
A room or direct chat requires its stable conversation ID. These endpoints
require an account-wide worker with `commands` and `read`. The server applies
the account’s command and target permissions in the selected scope.
When the account can run `/sudo`, its catalogue entry lists the commands
available through it, including their documented subcommands.

The [schema](bot-v2.schema.json) is normative for shapes and types. Validate the
named `definitions` entry for each payload, or `ServerFrame` / `ClientFrame` for
socket directions. Unknown request fields are rejected. UTF-8 byte bounds,
permissions and history bound combinations have additional server checks.
HTTP has no request-correlation `id`; its response belongs to the request.

A snapshot is the scope-filtered browser snapshot: `rooms`, `direct`, `unread`,
directory fields and `sync` use the browser projections and feed the same delta
logic. It adds `account:{id,username}`, `credential` and a compact
`conversations` array for stable-ID clients. Each summary has stable `id`,
current display/routing label `view`,
`permissions:{send,reply,react}`, filtered `members`, `content_revision`, and `unread` metadata. Unavailable unread
metadata is `null`; healthy conversations still appear. Workers must defer that
conversation's baseline until metadata recovers, rather than treating it as zero.
The directory contains only readable conversations. An empty member list can
mean member-list access is absent. The optional `policy_revision` is the current authorization policy revision;
workers may share native command catalogue reads until it or the credential
changes. `server_instance` changes on server restart and also invalidates that
cache. Snapshots without `policy_revision` require live catalogue reads.
The snapshot carries filtered browser rooms, direct tails and permitted commands
so socket deltas share the exact browser baseline, while excluding browser-only
settings and out-of-scope directories.

Use the **conversation ID** in every operation. IDs are opaque strings of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens;
never derive them from names. Rename preserves an ID. Delete/recreate uses a
new ID, so an old request cannot be redirected into a replacement conversation.
Existing private conversations work the same way; their participants remain
fixed. `POST /api/bot/conversations` requires an account-wide worker with the `create` operation and existing
account permissions. Rooms require `/room` and `w:room.create`; direct conversations
require `/tell`, private send access, and `w:private.create` when the pair does not
already exist. Creation does not grant authority that the account lacks. Existing
direct pairs return the same ID without sending a message; room name collisions
return `conflict`. Bots created with room defaults need explicit operator grants
before initiating either kind. Creation is not automatically retried by the client.

## Media and profiles

Bot bearer credentials are accepted on explicitly registered route and method
pairs after `Bot-Api-Version: 2` negotiation. Other registered routes reject
Authorization headers even when a valid session cookie accompanies them.
Unmatched URLs use the normal fallback. Shared handlers apply the worker's
credential scopes and account grants.
Single-object inspection and signed links
use the shared media and avatar routes.

These routes accept expiring worker tokens with scoped or account-wide access.
Issuer tokens cannot call them.
Worker capabilities intersect their explicit operations, conversation IDs and the
account's current grants. The newly shared attachment and profile routes use the
existing `read` and `profile` operations. To grant a missing operation, issue a
replacement credential. Machine
requests require bearer authentication, do not fall back to a session cookie and
need no Origin header. Existing production ingress rules apply.

| Capability | Worker-token requirements |
| --- | --- |
| Media configuration | `read` (no conversation-specific data) |
| Media info/download | `read` and the attachment's conversation ID |
| Media allocation/completion/abandon | `media_upload`, `read`, `send` and the upload's conversation ID |
| Batch media resolution and individual signed links | `read` and the same access as the corresponding media or avatar read |
| Personal library list and management | `read`, `library`, and account-wide scope |
| Avatar info/download | `read`; another account must be visible through an allowed conversation's members/peer or retained history |
| Own avatar set/upload/complete | `profile` |
| Own global name color | `profile` |
| Own room name color | `profile` and that room's conversation ID |
| Conversation attachment listing via `GET /api/media?view=VIEW` | `read` and that conversation ID in scope |
| Room avatar allocation and completion via `POST /api/rooms/{room}/avatar/uploads` and `POST /api/rooms/{room}/avatar/uploads/{id}/complete` | `profile`, the room in scope, and the account’s room-avatar grant |
| Own display name via `POST /api/displayname` | `profile` and, for room overrides, that room's conversation ID |

Library assets use the same shared media retrieval routes. Conversation-scoped workers
can read a library asset only through a retained reference in an allowed readable
conversation; independent account ownership or a saved library entry cannot widen
the token's scope. Scoped sends may reuse an asset already referenced in the target
conversation, and cannot publish a hidden asset solely because the account owns
it. Account-wide workers retain the account's independent library access. Library
membership and ownership management use the dedicated library routes.

`profile` explicitly delegates the bot account's own global appearance, even on a
conversation-scoped token. It does not authorize another account's profile or
arbitrary metadata. Omit it from room workers that should not change shared
appearance. A `read` token may inspect its own selected avatar; global account
directory grants and visibility through other conversations cannot expose other
accounts' avatars outside its scope. Account-wide tokens have no additional token
scope restrictions, but still need the same account grants and ownership checks.

| Method and endpoint | Request / response schema |
| --- | --- |
| `GET /api/media/config` | `MediaConfig` |
| `GET /api/library` | `LibraryQuery` → `LibraryListResponse` |
| `POST /api/library/{id}` | `LibraryChangeRequest` → `Ok` |
| `POST /api/media/resolve` | `MediaResolveRequest` → `MediaResolveResponse` |
| `GET /api/media/{id}/link` | Optional `MediaDownloadQuery` → `SignedLink` |
| `GET /api/avatars/{id}/link` | `SignedLink` |
| `POST /api/media/uploads` | `MediaUploadRequest` → `UploadResponse` |
| `POST /api/media/uploads/{id}/complete` | No request body required; `MediaResponse` |
| `POST /api/media/uploads/{id}/abandon` | No request body required; `Ok` |
| `GET /api/media/{id}/info` | Optional `MediaInfoQuery`; `MediaInfo` |
| `GET /api/media/{id}/file` | Optional `MediaDownloadQuery`; 307 redirect |
| `POST /api/avatars` | `AvatarRequest` → `Ok` |
| `POST /api/avatars/uploads` | `AvatarUploadRequest` → `UploadResponse` |
| `POST /api/avatars/uploads/{id}/complete` | No request body required; `AvatarCompleteResponse` |
| `GET /api/avatars/{id}/info` | `AvatarInfo` |
| `GET /api/avatars/{id}/file` | 307 redirect |
| `POST /api/color` | `ColorRequest` → `Ok` |

For attachments, allocate with `{conversation_id,filename,size,hints?}`, PUT
bytes directly to the returned `upload.url` using exactly its supplied headers,
then complete the upload. Allocation/completion still require current
conversation read/send and `w:media.upload`; default bot provisioning does not
grant upload. Quotas, size limits, ownership, retention and cleanup are shared
with browser uploads. Abandon removes an unused reservation. Download and info
require current conversation read access and an attached, available object;
`include_expired=true` on info can inspect expired attachment metadata.
`download=true` requests attachment disposition on file downloads.

The returned `path` is the canonical browser media path used in message Markdown,
e.g. `/api/media/ID/file` (including the configured base path). Send that path in
`POST /api/messages`; do not replace stored Markdown links with bot-specific URLs.
For machine retrieval, request `/api/media/ID/info` or `/api/media/ID/file` instead.
Downloads return a presigned bucket URL in Location, valid for at most 60 seconds
and shortened to remaining retention. Follow it without forwarding the bot bearer
header to storage. Retraction/expiry/access revocation prevents issuance of new
URLs; an already-issued URL can remain usable until it expires.

Library list filters, cursor pagination, collection and recent sections, and
management actions follow the [personal media library contract](protocol.md#personal-media-library).
Use `sections=true` to read recents alongside the first collection page.
Pass a stable conversation ID as `source_conversation` when saving or acquiring
from a retained message. To create a library asset, allocate a raster image
upload with `conversation_id:"@library"`, perform the signed PUT, then complete
it. Completion saves the asset and establishes ownership. To send an existing
asset, put its canonical `/api/media/{id}/file` path in the message Markdown,
including the configured base path. The destination conversation’s send and
media authorization checks still apply.

`POST /api/media/resolve` accepts 1–32 items with `kind` (`media` or `avatars`),
canonical UUID `id`, and optional `link` and `download` booleans. Items are
returned in request order, with `status`, either `info` and `lease_seconds` or
an item-level `error` string, and an optional `link:{url,expires_in}`.
Read leases are capped by worker credential expiry and any future asset expiry.
Scoped workers only get library results backed by a retained reference in an
allowed readable conversation. Each individual `/link` returns `{url}` using
the same authorization and signing path as its `/file` redirect.

Avatar allocation uses `{size,upload_id?}` (1–65,536 bytes); the optional canonical
UUID supports allocation retries. PUT and complete as above. Completion validates
PNG/JPEG/WebP and selects the avatar atomically. Avatar `path` values retain the
canonical `/api/avatars/ID/file` form; machine downloads use the same file route with a bearer credential.
Avatar uploads are self-service and do not require `w:media.upload`, but retain
account quota and allocation limits. `POST /api/avatars` sets an allowed external
HTTPS URL with `{url}` or clears it with `{url:null}`; `avatar_hosts` still applies.

`POST /api/color` accepts `{color,room?}`. Color is one of the fixed palette names or
null to clear; room is a stable room ID, omitted/null for the global default.
Global own-color updates need no color grant; room updates require the existing
own-color permission. These routes cannot edit another account's profile or
arbitrary metadata. Use authorized native `/user get` and `/user set` commands for
metadata. Worker snapshots report global name colors and overrides in visible
rooms through the shared profile projection.

Uploads and profile changes use their existing allocation/profile rate limits;
they do not acquire message-send idempotency receipts. Retry avatar allocation
with the same upload_id; repeating completion cannot select an older avatar over
a newer one. Attachment allocation has no idempotency key: a lost allocation
response may leave a pending reservation for cleanup. Every shared path requires
the v2 version header; there is no unversioned namespace.

## Messages and reactions

Send `{conversation_id,text,reply_to?,markdown?}` with a fresh idempotency key.
Text is trimmed, supports 1–4,000 Unicode characters, and remains literal even
when it starts with `/`. Markdown defaults to true. Send `markdown:false` for
plain text. All v2 sends require the worker's `send` operation and the account's
read and send grants. Replies also require the worker's `read` operation and the
account's `/reply` grant. The reply target must be retained in the selected conversation.

Both plain sends and replies return `{message,replayed}`. A message contains
stable `id` and `author_id`, current author label `from`, text/format/edit marker,
UTC epoch-second `time`, global `sequence`, nullable reply quote, filtered
mention usernames and reactions. Reply quotes capture at most 160 characters.
For output over 4,000 characters, the reference client's `sendLong` splits at
Unicode character boundaries into independently keyed messages prefixed `[i/n]`.
Each part gets a stable numbered output slot. A failed batch may leave a visible
partial response; replay resumes its saved parts. There is no batch transaction.

There is no automatic invocation: an agent chooses how to act on `mentions`.
An authorized room-wide mention appears as the optional boolean `mention_all`
on a message. The `mentions` list still contains individual targets. SimpleBot
uses only individual mentions to trigger mention-only room responses. Sending
a room-wide mention requires the bot account's effective
`w:message.mention.all` permission in that room as well as ordinary send access.
Each mention starts one worker turn; the agent may use tools, reply once, or
finish silently. The message’s `from` field supplies the sender’s username alongside
`author_id`; workers must include both when constructing the current model input.

Reaction updates set this account's membership to `active:true` or `false`.
Repeating the same request is a no-op, unlike a toggle command. Reactions support
1–128 Unicode characters without controls or leading/trailing whitespace, with
at most 32 distinct reactions per message. Read/react and `/react` grants apply.
An HTTP success does not promise exactly-once external tool execution.

## Retries and history

`Idempotency-Key` is required on sends: one header containing 1–128 ASCII letters,
digits, dots, underscores, colons or hyphens. Persist the key and payload before
sending. Keys belong to the stable account across credential rotation and rename.
Their fingerprint covers conversation ID, trimmed text, reply target and format.

A matching retry returns the current retained message with `replayed:true`,
without another send or broadcast. Different content returns
`idempotency_conflict`. A receipt and message commit in one SQLite transaction
and survive server restart. Removed messages return `message_gone`; missing
conversations return `not_found`. Current grants and credentials are rechecked.

Receipts last 24 hours from the original send; replay does not extend expiry.
Each account holds at most 4,096 live receipts. Capacity rejects new keys rather
than evicting a guarantee. After expiry, a reused key is a new send. Receipts
store a digest and identifiers, not copied message text. Account deletion clears
them. These explicit bounds keep storage predictable.

History pages are ascending, at most 100 messages and approximately 1 MiB.
`before`/`after` are exclusive global sequence cursors and mutually exclusive;
`start`/`end` are inclusive and ordered. `around` cannot combine with other bounds.
`limit` is 1–100, default 100. `message_id=ID` loads the page around a retained
message in the selected conversation, mutually exclusive with all sequence
bounds. Missing, removed and foreign-conversation IDs return `not_found`. This
lets a worker retrieve a quoted message beyond its recent context without
scanning intervening pages. Continue using the first/last sequence and
`has_before`/`has_after`. Global sequence gaps are normal. `content_revision` increases on sends,
edits, reactions, retractions and cleanup, independently of sequence. Compare it
in `/api/me`, history and `conversation`/`conversation_delta` frames. To reconcile edits/deletions,
rescan retained history and compare IDs/content with worker state; an `after` cursor
alone cannot detect them. Pass `content_revision` on every rescan page to pin one
revision; mismatch returns `conflict`, so restart the rescan. This is retained-state
reconciliation, not a durable event log; removed/expired content cannot be recovered. Concurrent changes can
return `conflict`; retry the page. Retention or cleanup can erase offline input.

`POST /api/read` advances the account's shared read cursor monotonically. Repeating an
already-advanced cursor succeeds even after its message expires. A new cursor
must identify a retained message. Worker processing checkpoints are separate
from read acknowledgements; never use `/api/read` as a processing acknowledgement. It clears the same unread
badge seen by humans logged into this account. The request requires explicit
`acknowledge_shared_unread:true` and restricted tokens need `read_ack` as well as
`read`; omit `read_ack` from ordinary worker credentials.

## WebSocket contract

Connect to the shared browser socket at `/ws?delta=1`. It emits a scope-filtered
browser `snapshot`, then `conversation` replacement tails or
`conversation_delta` frames, plus `presence` for account-wide workers.
Shared-read changes send a fresh snapshot. A `resume` token replays retained revisions when the server still
has the checkpoint; otherwise the next frame is a fresh snapshot. It carries no
durable event log. Apply deltas to a matching baseline and use history when
the visible tail cannot cover the durable processing cursor. Catch up on
reconnect and deduplicate by sequence and message ID. Snapshots are baselines, not instructions to replay every
old mention; persist checkpoints separately from socket resume state.

Incoming text frames accept command discovery controls described below and
`{kind:"activity",conversation_id,state:"working"|"idle"}`. Activity requires send
access and the `activity` operation; readers of that conversation receive the
state, stable `account_id`, the bot's current `username`, and an `expires`
timestamp 30 seconds ahead. Older servers omit `username`; clients fall back to
a generic label. The signal is transient, not persisted or replayed; refresh
working state before expiry and send idle on completion. Browsers with current
conversation read access also receive these signals. An optional `draft` string
(at most 4,000 Unicode characters and 16,000 UTF-8 bytes) carries provisional
plain text. Browsers show the bot's display name, status, and draft in a
height-limited scrolling panel above the composer. Readers can
hide the panel under Settings → Preferences. Activity expires after 30 seconds
and clears on idle or disconnection. Drafts never enter history, unread counts,
Markdown rendering or retry receipts.
Workers must discover `ActivityRequest.properties.draft` in the schema before
sending it to older servers. SimpleBot throttles updates to at most two per second
and streams ordinary content only; tool arguments and reasoning are never shown. Accepted activity frames receive `config_ack` with
`id:null`. Activity is available to bot API sockets. Presence frames contain the
account-authorized online directory; conversation-restricted tokens omit this
account-wide directory. Chat writes use
`POST /api/messages` and `PUT /api/reactions`. Ping/pong is handled by the
WebSocket library: server pings
every 25 seconds and closes after 75 seconds without incoming traffic. Incoming frames
are at most 64 KiB; slow sends time out after five seconds. Revocation/disabling
closes affected sockets. Reconnect with backoff and check credentials on 401.

### Opt in to Stop signals

Include a unique `run_id` in a `working` activity frame to advertise that this
run accepts interrupt signals. Use the same ID for its draft refreshes and its
final `idle` frame. Use a fresh ID for every new run and keep IDs opaque (1–128
ASCII letters, digits, dots, underscores, colons or hyphens). Omit `run_id` on
activity for workers or runs that do not handle interrupts.

The web client shows **Stop** beside the activity for conversation writers.
The server verifies the browser session and its current conversation read and
send grants, then queues this frame for the worker socket that advertised the
matching live run:

```json
{
  "kind": "interrupt",
  "conversation_id": "ROOM_ID",
  "run_id": "RUN_ID",
  "requester": { "account_id": "USER_ID", "username": "alice" }
}
```

Workers must opt in explicitly and receive signals while their run is still in
progress. Use the verified requester identity to apply worker policy. The
worker decides whether and how to interrupt and what, if anything, to send in
response. The server requires no reply frame and does not change ordinary
message or activity behavior on receipt. The browser reports that Stop was
requested after queueing. A signal is transient, never enters chat history,
and is not replayed after reconnect. The server discards a queued signal if the
target run has ended, expired, or been replaced before delivery.

Configuration belongs to each worker. Use its advertised mention commands, such
as `@helper /config get` or `@helper /config set key "value"`; the worker
validates values and enforces its own owner/admin policy. `/bot config` is not a
server command. The socket RPC frames `config_ready`, `config_request` and
`config_response` are unsupported.
The `config` credential operation remains the gate for verified source context
used by private worker commands. Legacy `r:bot.config` / `w:bot.config` grants
remain readable in saved policies for compatibility but expose no remote RPC.

Accepted command/activity controls receive `{kind:"config_ack",id}` (the existing
acknowledgement name is retained); errors use `{kind:"error",id,error}`.

## Command discovery

`GET /api/bot-commands?conversation_id=ID` returns
`{conversation_id,bots:[{account_id,username,commands}]}` for live advertised
mention commands. Omit `conversation_id` for `{conversations,next}`, and pass
`next` as `after` to read the next page. The query and both response shapes are
described by `BotCommandDirectoryQuery` and `BotCommandDirectoryResponse`.
The route requires the worker’s `read` operation and restricts results to its
allowed conversations. The existing account read, send, member visibility and
operator-only command filters still apply. Use `GET /api/bot/commands` for the native
server command catalogue.

Command discovery is part of Bot API v2. Workers should define structured
mention commands (`@bot /command ...`) for user-facing actions and controls and
publish their supported command catalogue to the server so browsers can offer
live autocomplete without polling the worker. A worker registers its catalogue
handler with `{kind:"commands_ready"}` after receiving its baseline snapshot,
including when it has no commands. Observation-only sockets do not register.
This needs `read`, with `send`
required on conversations whose commands are advertised; it needs no operator
configuration grant or new credential operation. One command runtime owns an
account at a time. Repeating registration on that socket is safe.

The server sends `{kind:"commands_request",id,conversation_id}` for the worker's
readable, writable conversation IDs. Respond on the same socket with:

```json
{
  "kind": "commands_response",
  "id": "REQUEST_ID",
  "commands": [
    {
      "name": "/model",
      "usage": "/model",
      "description": "Display the bot model settings"
    },
    {
      "name": "/history",
      "usage": "/history [mode]",
      "description": "Read history",
      "subcommands": [
        {
          "name": "before",
          "usage": "/history before <sequence>",
          "description": "Read older messages"
        }
      ]
    }
  ]
}
```

The server caches validated catalogues for the lifetime of the worker's
authenticated socket until the worker disconnects, loses conversation access,
or sends `{kind:"commands_changed"}`. There is no per-catalogue TTL or periodic
re-query while the socket stays online, so publishing commands adds no steady-state
traffic; when a bot's supported commands change, send `{kind:"commands_changed"}`
to republish them immediately and notify connected browsers. Current credentials,
conversation access and operator visibility are still rechecked on every read.

Return an empty array for no commands. Responses contain command metadata only,
never secrets or requester-specific private information. Set `operator_only:true`
on commands intended for the bot owner or global administrators; child commands
inherit a protected parent’s visibility. The browser endpoint filters these
commands using the viewer’s current authority. This is suggestion privacy, not
execution authorization: each worker defines and enforces its own command ACL. The
worker derives this list from its actual handlers, configuration and credential
capabilities without a model call. Command metadata does not authorize execution.
Send `{kind:"commands_changed"}` when settings change the catalogue; the server
invalidates old requests/cache and queries the current conversations again.
Directory and permission changes refresh discovery in the background, preserving
eligible catalogues and outstanding requests. Current credentials, conversation
access and operator visibility are still checked on every metadata read. Explicit
`commands_changed` cancels pending requests and removes the old catalogue before
rediscovery. Chat sends and history revisions do not trigger discovery. Registration/responses/changes receive the existing control
`config_ack` frame; errors retain the request ID when available.

Each request has a sixty-second deadline, at most eight in flight, and at most 256
conversations per runtime, selected in stable conversation-ID order. Each catalogue admits at most 64 command nodes total
and 32 KiB serialized JSON. Commands may contain `subcommands` arrays, up to three
levels including the root. Root names match `/[a-z0-9_-]{1,32}`; child names match
`[a-z0-9_-]{1,32}` without a slash. Names must be unique among siblings. Usage
starts with the full command path (for example `/history before`) followed by a
space or ends there. Usage/description are at most 256/512
UTF-8 bytes with no control characters. Description must be nonempty. A runtime
caches at most 256 KiB of catalogue JSON. The server admits at most 128 command
runtimes and 8 MiB of cached catalogue JSON across them. Replacements are checked
before publication; capacity rejection preserves the previous entry. Malformed, unsolicited, expired,
cancelled and wrong-socket responses are rejected. Responses to issued requests
do not consume the unsolicited control-frame budget. A rejected response leaves
its pending request available for correction until the original deadline; only
successful publication consumes the request. Async verification/inspection
failures retain the socket's discovery registration and catalogue state.

Timed-out requests are retried up to three attempts per conversation; routine
metadata changes do not continually cancel a slow response.

Caches live only with the authenticated socket. Reads recheck credential
expiry/revocation, current bot grants, and conversation visibility. Disconnect
removes the catalogue; reconnect registers and discovers again.

Completion descends through these subcommands locally; typing never queries the
worker. Selecting `/history` opens its modes, and selecting `before` inserts
`@BOT /history before ` while showing the sequence argument hint. A leaf's
arguments are free text. Metadata describes syntax; the worker still parses and
validates the ordinary message. Bot accounts need explicit private-conversation
grants for DM discovery and execution, just as for all other Bot API operations.

`GET /api/bot-commands` is the browser-session endpoint. Responses contain
`{conversations:[{conversation_id,bots:[{account_id,username,commands}]}],next}`,
including only conversations with at least one visible bot command.
Pages contain at most 32 conversations and target 512 KiB of serialized entries;
a single larger conversation is included for progress, bounded by the existing
128-publisher and 32-KiB-per-catalogue limits. Request `?after=NEXT` until `next`
is null to read the complete directory in stable conversation-ID order. Each entry applies live viewer and plugin
credential permissions; inaccessible conversations and protected commands are
filtered. Reading the cache does not send a plugin request. The optional
`?conversation_id=ID` form returns a single `{conversation_id,bots}`.
Browser WebSocket `snapshot` and `resumed` frames advertise `bot_commands` so
clients skip startup fetches when no visible bot commands exist; live
`bot_commands` frames drive updates (with `empty:true` clearing the cache
without an HTTP fetch), and idle fallback refreshes wait one hour. Switching
conversations and typing reuse local metadata.

## Errors and limits

HTTP errors use `{error:{code,message,retryable}}`. Branch on `code`, not message
text. The same error object appears inside socket errors. `retryable` describes
an error category; only repeat operations whose recovery rule permits it.

| Code                              | HTTP                | Meaning                                                                                            |
| --------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------- |
| `invalid_request`                 | 400/415/422         | Invalid fields, JSON, content type or bounds                                                       |
| `missing_version`                 | 400                 | Bot-Api-Version is absent on a bot request                                                         |
| `invalid_version`                 | 400                 | Bot-Api-Version is not exactly one integer, including duplicates or whitespace                     |
| `unsupported_version`             | 400                 | Bot-Api-Version is an integer other than 2                                                         |
| `unauthorized`                    | 401                 | Missing/revoked/disabled credential                                                                |
| `forbidden`                       | 403                 | Current access or production ingress denied                                                        |
| `not_found`, `method_not_allowed` | 404/405             | Missing resource/route or wrong method                                                             |
| `conflict`                        | 409                 | Revision changed or room exists; rescan/retry desired-state operations, inspect creation conflicts |
| `idempotency_conflict`            | 409                 | Key reused with a different payload                                                                |
| `message_gone`                    | 410                 | Original send/new read position no longer retained                                                 |
| `payload_too_large`               | 413                 | HTTP body exceeds 64 KiB for message and command POSTs, or 32 KiB for other requests                |
| `rate_limited`                    | 429                 | Input budget exhausted                                                                             |
| `idempotency_capacity`            | 429                 | Receipt capacity exhausted                                                                         |
| `runtime_rejected`                | 400 (socket object) | Configuration handler already owned                                                                |
| `unavailable`                     | 5xx                 | Temporary worker/storage failure                                                                   |

Messages, reaction updates, read-cursor requests, credential issuance and conversation creation share 30 inputs per ten
seconds per account,
including retries and credentials. Control frames have a separate per-socket
30/ten-second budget. HTTP admission/socket limits are shared with the browser.
429 responses provide conservative `Retry-After` seconds: 10 for input budgets,
86,400 for receipt capacity. JSON numeric sequences/revisions fit safe integers.

For the runnable reference worker and checkpoint guidance, see
[Agent development](agent-development.md). Persistence/upgrade rules are in
[Data](data.md); checks are in [Testing](testing.md).

## Server commands, source context and ownership

Native server commands and a worker's own message commands are separate.
`GET /api/bot/commands` returns server syntax allowed by the bot account's current command
grants. `POST /api/bot/commands` executes that syntax as the bot, with current command and
action/target checks through the ordinary engine. It needs `read` and `commands`
credential operations and an account-wide conversation scope, because text
commands can explicitly name other targets. Bot-management, password/provisioning
and browser-only controls are excluded from this model-facing route. Room
creation, memberships, messages/reactions/history, renames and delegated grant
operations use the bot's ordinary grants. An admin bot has its corresponding
admin commands; a user claiming to grant access in a message changes nothing. The
reference worker forwards this catalogue unchanged as the model's command ACL and
refuses only commands outside it, so a conversation-scoped or `commands`-less
credential loses the tool entirely and the worker logs the denial.

Command POSTs require a durable `Idempotency-Key`, just like message sends, but
use a separate receipt namespace. The key is bound to the stable bot account,
conversation ID and command (outer whitespace trimmed). Repeating that request
returns the original result with `replayed:true`; another payload with the same
key returns `idempotency_conflict`. Use a new key for a new logical invocation,
including a fresh read-only query.

The server commits the command effect and serialized outcome in one SQLite
transaction. Nested room/account/message changes use savepoints. A rejected
command rolls back its effects and records its terminal error; a storage failure
rolls back without recording a terminal outcome. A lost response can therefore
be recovered by retrying the identical keyed POST or querying
`GET /api/bot/commands/receipts/KEY`. Receipt states are `succeeded`, `failed`, or
`not_found`. `not_found` means no retained receipt, not proof that an expired
request never ran. Concurrent retries serialize and cannot duplicate the effect.

Receipts survive restart and renames, last 24 hours, and are bounded to 4,096
entries and 4 MiB of serialized outcomes per account, with at most 64 KiB per
outcome. Capacity rejects new requests rather than evicting live guarantees.
`created`/`expires` are epoch seconds. After expiry a reused key can execute again;
workers must never automatically replay an uncertain command outside that
window. Receipt lookup requires a currently valid, account-wide credential with
`read` and `commands`; revocation/disablement still deny access. A saved outcome
remains retrievable when the original target was removed or its grants changed,
so a successful destructive command does not become unknowable. Account deletion
clears that account's receipts. Outcomes can contain private command output and
belong in the same protected data backups as chat history.

The SimpleBot example saves intent/key/time before calling, retries the same key,
resolves pending keyed outcomes on restart, and feeds recovered results back to
the model. Legacy unkeyed tasks and commands near/outside receipt expiry require
inspection. Message-send receipts retain their separate existing guarantees.

Workers may query `GET /api/bot/message-context` for a retained source message they can
read. This requires the credential's `read` and `config` operations in that
conversation. The source author is resolved from the stored `author_id`, never
from caller-supplied role or author names. The response is:

```json
{
  "author": {
    "id": "ACCOUNT_ID",
    "username": "alice",
    "groups": ["admin"],
    "permissions": null
  },
  "bot": {
    "id": "BOT_ID",
    "groups": [],
    "owner_id": "OWNER_ID",
    "owner": "alice"
  }
}
```

`permissions` is the author's effective action permissions in this conversation,
returned only when the bot itself has `r:policy.read` there; otherwise it is null.
The worker applies its own access policy using these trusted facts. The server
neither interprets nor implements the worker's private commands. simpleBot uses
owner/admin access and retains the protected-su boundary. Source/context lookups
recheck current credentials, identity, read access and content revision.

A registration persists an optional stable `owner_id` in its existing metadata.
New bots are owned by their human creator; stdin-created and legacy registrations
have no owner until a global administrator assigns `/bot owner BOT USER`.
`/bot info` reports the owner. Renames preserve ownership; deleting its account
clears it. Ownership authorizes only the bot's chosen private controls, not server
`/bot` management or credential issuance. The `/bot` family keeps its existing
server management grants and global administrator boundary.

## External worker context and responsibilities

The server owns identity, chat, grants, bounded history and durable write
receipts. Models, agent loops, schedules and external tools remain worker-owned.
Restarting a worker does not require a durable event stream: discard its model
context, fetch a recent history page, retrieve explicitly referenced
messages by `message_id`, and request more pages only when needed. Retention still
applies; no endpoint recovers deleted or expired content. Delivery keys and
processing/outbox records should survive restart to prevent duplicate effects.

The optional SimpleBot demonstrates this separation with a fixed system prompt,
separate configurable personality preferences, public `/help`, `/ping` and
`/metrics`, and owner/admin controls. It seeds context with 50 recent messages,
then appends stable history chunks for provider prefix caching. Cached rows are
revalidated and rebuilt when edited, removed or no longer retained. In-memory
context is bounded and discarded on restart; processing/outbox records survive.
`model.contextTokens` defaults to 32768 total input/output tokens and
`model.compactTokens` to 24576 input tokens. Compaction discards oldest
context and keeps history retrieval available, without an extra model call.
Provider-reported input counts are authoritative: unchanged requests use their
measured count, appended content adds only a new-suffix estimate, and actual
usage reaching the compaction threshold rebuilds the next answer's history.
Context rebuilds invalidate the baseline; new/rebuilt inputs and providers
without usable usage still need estimates. No extra model calls are made just
to count tokens. `/metrics` distinguishes measured counts from projected budgets,
alongside current-conversation usage/cache counters and reporting coverage;
missing telemetry is unknown, not zero. Short command
catalogues, duplicate suppression and bounded tool loops reduce unnecessary
calls without embedding any model runtime in the chat server.

Browser discovery failures retry with 30-second exponential rests capped at five
minutes, shared across catalogue-version changes within the same authority.
Successful directories are cached for one hour (backing off up to four hours when
unchanged), and WebSocket `bot_commands:false` / `empty:true` hints skip HTTP
fetches completely while no visible bot commands exist.
WebSocket catalogue notifications and changed conversation membership invalidate
the directory without resetting its outage backoff. Typing and ordinary renders
never bypass failed-request backoff.
