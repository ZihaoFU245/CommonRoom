# HTTP and WebSocket protocol

All paths are relative to the configured `base_url`. Nginx serves web assets and proxies HTTP API requests and WebSockets to the server's single backend listener. At root hosting the endpoints are:

| Endpoint | Request | Response |
| --- | --- | --- |
| `POST /api/register` | `{username,password,invite}` | 201 `{ok:true}` |
| `POST /api/login` | `{username,password}` | `{ok:true}` and HttpOnly session cookie |
| `POST /api/logout` | `{}` | `{ok:true}` and cleared cookie |
| `GET /api/session` | Cookie credential | `{ok:true,account_id,keep_logged_in}` or 401; lightweight reconnect authentication |
| `POST /api/session` | `{account_id,keep_logged_in?:boolean}` | `{ok:true,expires,offline_expires,session_id}`. Records activity and renews a remembered session on normal use. Supplying the option enables renewal or caps the remaining lifetime at 12 hours. Expiries are Unix seconds. |
| `GET /api/session/devices` | Cookie credential | `{account_id,devices:[{id,label,last_active_at,current}]}` lists the account's active browser sessions. Last activity is Unix seconds or null. |
| `POST /api/session/devices` | `{account_id,device_id}` | `{ok:true}`; revoke another active session of the same account. A missing target is an idempotent success. The current session uses `POST /api/logout`. |
| `GET /api/version` | Cookie credential | `{server_version,server_commit,ui_build}`; `ui_build` is null when the deployed UI fingerprint is unavailable |
| `POST /api/sync` | `resume`, `session_id`, optional `colors` and `delta` (0 or 1), and optional `view` | 204 when unchanged, `{status:"updated",resume,frames}` for a bounded replay, or `{status:"foreground"}` when a fresh foreground snapshot is needed |
| `POST /api/account` | Cookie credential | Self-service username or password update |
| `GET /api/me?room=...` | Session cookie, optional preferred room view and `colors=0|1` | Authorized `Snapshot` with the preferred visible tail prioritized |
| `GET /api/history?view=...` | View + sequence cursors/range + limit | `{view,messages,revision,has_before,has_after,name_colors}` |
| `POST /api/read` | `{view,through}` | `{ok:true}`; targeted read update if cursor advanced |
| `POST /api/displayname` | `{value:string|null,room?:string|null}` | `{ok:true,sync}`; self only; omit room for global default; stable room ID requires own/any displayname permission |
| `POST /api/bot-interrupt` | `{account_id,conversation_id,run_id}`; browser session with current read and send grants | `{ok:true}` when the transient Stop signal is queued for the matching worker run |
| `POST /api/preferences` | `{values:{key:string|null},initialize?:boolean,reset_notification_filters?:boolean,pin_contact?:string,move_pin?:{id,neighbor,direction}}` | `{values,sync}`; validated own-account settings; initialization fills only absent keys, normal updates patch/unset; reset requires empty values and clears account filter overrides and bot-filter preferences; private metadata notice after commit |
| `GET /api/notifications/push` | — | `{public_key:string|null,installed:boolean,subscription_id:string|null}` for the current browser session |
| `POST /api/notifications/push` | `{subscription:{endpoint,keys:{p256dh,auth},scope?}|null,account_id?}` | `{ok:true}`; attach or remove the current browser session's Web Push subscription. When supplied, `account_id` must match the signed-in account. |
| `POST /api/color` | `{color,room?}` (palette name or `null`; stable room ID or `null` for `@global`) | `{ok:true}`; own account only; root needs no color grant, room requires `w:account.color.own` or `w:account.color.any`; metadata notice on change |
| `GET /api/bot-commands?after=...` | Session cookie | `{conversations,next}`; up to 32 entries, 512 KiB target; follow `next` with `after` |
| `GET /api/bot-commands?conversation_id=...` | Session cookie; current read/send/member access | Cached `{conversation_id,bots:[{account_id,username,commands}]}` |
| `POST /api/media/resolve` | Media read batch | See the contract below |
| `GET /api/health` | No session required | 200 `ok` (`text/plain; charset=utf-8`) |
| `GET /ws` | Session cookie and allowed Origin | WebSocket upgrade |

`POST /api/media/resolve` accepts
`{items:[{kind,id,link?:boolean,download?:boolean}]}` with 1..32 items, a
session and an allowed Origin. It returns
`{items:[{kind,id,status,info?,lease_seconds?,link?,error?}]}`; optional links
contain `{url,expires_in}`. Read-only leases default to 900 seconds, with
per-item errors.

Registration requires an allowed browser origin. The API accepts up to ten
registration attempts per minute per verified client IP. Empty, malformed, or unusable
invite codes return 400, and a taken username returns 409. Account creation and
redemption commit together. Sign-in uses the existing login endpoint.

Browser API errors contain `{error:string}`. Bot API errors contain `{error:{code,message,retryable}}`; see [Bots](bots.md). Production requests must come from the configured trusted socket-peer IP. Browser and proxied requests require `X-Forwarded-Proto: https`; direct bearer-authenticated bot requests on registered bot-capable paths can omit it only with explicit `direct_bot_http` opt-in (default false). Login/logout/read and the WebSocket handshake check browser Origin; machine requests instead use the bearer credential and `Bot-Api-Version: 2`. The reverse proxy must overwrite forwarded headers. Cookies are HttpOnly, SameSite Strict by default, scoped to `base_url`, and Secure in production. No bearer token is exposed to JavaScript. Browser-only routes reject Authorization headers. Registered shared paths (`/api/me`, `/api/history`, `/api/read`, `/api/messages`, `/api/reactions`, `/api/bot-commands`, media/library/avatar/color paths and `/ws`) accept either a browser session or a v2 worker credential; each caller’s own authentication and scopes apply. Shared machine media/profile behavior is listed in [Bots](bots.md#media-and-profiles).

The login page’s bottom-right gear opens a server settings card. Save stores a
normalized server directory URL in browser storage, scoped to this UI deployment;
Cancel discards edits. A missing scheme defaults to HTTPS and the path receives a
trailing slash. Blank input resets to the UI deployment URL. API requests,
WebSockets, managed media, and per-account preference caches use this server;
static UI assets continue loading from the page’s own deployment. The selected
server stays fixed during a session even if another tab edits browser storage.

For a separately hosted UI, the backend’s `origins` explicitly lists its
origin (maximum 32; HTTPS only in production), or `["*"]` to trust all supported
web origins. The wildcard echoes each concrete request Origin and excludes opaque
`null` origins. Browser API CORS permits cookies,
GET/POST, and the Content-Type/X-Chat-Name-Colors headers for those origins only.
Preflights never authenticate or mutate data; Bot API routes do not opt into CORS.
Successful browser preflights advertise `Access-Control-Max-Age: 600`, allowing
the browser to reuse method/header approval for ten minutes per URL and origin.
Rejected preflights and actual API responses do not advertise this lifetime.
Successful browser reads of `/api/me`, `/api/history`, `/api/bot-commands`,
`/api/library`, `/api/media` and `/api/media/config` use a content-derived weak `ETag` and
`Cache-Control: private, no-cache`. Every revalidation checks the current
origin, session and permissions. A matching `If-None-Match` returns a bodyless
`304 Not Modified` with the cache headers. Representations vary by Origin and
Cookie, and by `X-Chat-Name-Colors` for snapshots and history. Incomplete
snapshots, errors and other API responses use `no-store`. The browser handles
conditional requests and cached bodies in default fetch cache mode. Forcing
request-side `no-store` would bypass Chromium's preflight cache as well.
Preflight permission caching grants no file-byte access.
The same allowlist applies to browser API and WebSocket origin checks. Production
login/logout requests with an allowed Origin and `Sec-Fetch-Site: cross-site`
set Secure, HttpOnly, SameSite=None cookies. Same-origin and same-site requests
retain the default Strict cookie policy. Browser policies
that block third-party cookies can still prevent cross-site sessions; use UI and
API hosts on the same site in that case. HTTP development cookies remain Strict.

When the selected API is on another origin, controlled images, avatars, players
and source previews use canonical `/file` URLs through the UI's media worker.
The page and worker share batched `/api/media/resolve` results: metadata and a
read-only authorization lease, plus a signed storage URL only for byte-cache
misses. Valid leases serve cached bytes without network checks, including
ranges. Mounted media renew before expiry; hidden/unmounted media stop renewing.
Lease lifetime is configured by `media.authorization_lease_seconds` (default
900), capped by session/media expiry. Signed URLs remain separately limited to
60 seconds. Login/logout, unauthorized responses, server changes and disconnects
invalidate leases. Authority changes and scoped media events invalidate affected
resources; unrelated snapshots do not trigger attachment refreshes. Revocation
can remain stale until lease expiry when an invalidation is missed. See [Media
uploads](media-uploads.md) for the full read-cache and revocation contract.
Native downloads use a UI-scoped `media-download?file=...` worker navigation.
Managed controls wait for worker acknowledgement after startup and hard reload.
For HTTP without workers, the same resolver authorizes bounded tab-local image
bytes; other controls use direct signed storage URLs. Storage receives no chat
credentials. Neither signed URLs nor leases persist in preferences/localStorage.
Uploads and all mutations still require server authorization on every request.

Login throttling uses the client address from the configured `set_real_ip_from`
header (default `X-Forwarded-For`) only when the socket peer matches `trust`.
The proxy must overwrite it with one verified IP. Missing values use the peer
address; malformed, multi-address or repeated headers from a trusted peer reject
login with 400. Headers from other peers are ignored. Set `set_real_ip_from` to
`null` to use socket addresses only.

Login allows 10 failed attempts per IP and 20 per username in fixed 60-second
windows. Pending attempts reserve capacity; successful logins and internal
failures refund only their reservation. Successful logins do not clear earlier
failures. Tracking is bounded to 4,096 IP/username entries; saturation rejects
new entries with 429 until windows expire. Password work has its own budget
(default two workers), independent of the general HTTP pool; busy password workers
return retryable 503 across login, credential commands and stdin provisioning.
Failed verification logs the client IP without credentials or request bodies.
Each failed verification also applies per-username exponential backoff of 1, 2,
4, 8, 16 and then 32 seconds, bounded by the fixed minute window. A successful
verification resets the backoff, while prior failures still count toward limits.

Authenticated HTTP requests and socket commands share a per-account job allowance
(default eight). Excess requests return 429; disconnected requests retain
their allowance until accepted work finishes. Browser and bot sockets have
separate pools (default 128 and 64). Each account can hold four sockets per profile by default;
opening another closes its oldest socket. Bot socket controls share the
30-input/10-second per-account HTTP budget; expected discovery responses to
server requests remain exempt. Shutdown cancels sockets immediately.

Admission budgets and header/body/socket-write/request deadlines are configured in
`server`; see [Deployment](deployment.md#http-resource-limits). Browser HTTP bodies
are bounded to 4 KiB. Bot v2 allows 64 KiB for `/api/messages` and native command POST requests and 32 KiB for other machine requests. Body and handler deadlines return
408; oversized bodies return 413. Incomplete/rejected bodies close the connection.
Ordering waits exceeding their deadline return retryable 503 before mutation
commit. Accepted durable writes still finish commit/publication after HTTP
timeout or disconnection; a timeout does not imply rollback.

Messages allow 4,000 Unicode scalar values; command lines allow 4,100, including
the command itself. Passwords allow 128 UTF-8 bytes. Reactions allow 128 Unicode
scalar values; metadata values and upload hints retain their byte limits.

## Frames

Browser chat controls send `{id:number, room:string|null, operation, markdown?:boolean}`.
The operation is one of:

- `{kind:"send",text,recipient?}` sends a message. The optional recipient
  identifies a direct conversation, including one created by the send.
- `{kind:"reply",id,text}` posts a reply to a message in the selected conversation.
- `{kind:"edit",id,text}`, `{kind:"react",id,reaction,active?}`, and
  `{kind:"retract",id}` update a retained message in the selected conversation.
  A reaction toggles when `active` is omitted. Pass `true` to add it or
  `false` to remove it.

The server authorizes typed operations with effective action grants. The
optional `markdown` flag defaults to false and applies to newly created messages.
User-entered slash commands use `{id:number, room:string|null, text:string, markdown?:boolean}`
and still require their command grants in addition to action grants.
`/markdown on|off` and aliases are handled locally. Browser
`/user delete`, `/room delete`, and `/retract` commands wait for confirmation.
Private views send `@direct:peer` or `@private:a:b` in `room`.
`room` is null for the command console. IDs correlate acknowledgements
within the requesting socket. The server returns one of:

- `{kind:"notice",id,text}` or `{kind:"error",id,text}`: output for that request, visible only to its socket.
- `Snapshot`: `{kind:"snapshot",username,admin,groups,permissions,account_access,private_access,private_permissions,private_commands,policy_revision,users,online,colors,color_version,rooms,direct,private_peers,commands,available_rooms,unread}`.
- `{kind:"conversation",view,id,messages,unread,name_colors}`: the affected conversation’s latest up to 50 messages and one unread metadata object. Stable identity must match the directory; otherwise resync. Other conversations preserve their array references.
- Browsers opt into message deltas with `/ws?delta=1`. A `conversation_delta` carries the conversation identity, `base_revision`, current `unread` and name projections, the `removed` sequences, and `upsert` with only new or modified messages. The client sorts the resulting tail by sequence. Clients apply the frame against the matching socket baseline and reconnect for a fresh snapshot on a gap. The server uses a replacement tail if the base is unavailable or the delta would be larger.
- `{kind:"media",ids?:string[]}`: invalidate the listed media read
  leases/presentation records; omitted IDs invalidate all.
- `{kind:"bot_commands",conversation_id,empty?}`: invalidate the cached command directory; the ID is one currently readable conversation from the changed batch. When `empty` is `true`, no visible bot commands remain and browsers clear the cache without an HTTP fetch; otherwise fetch all directory pages in the background. Browser WebSocket `snapshot` and `resumed` baselines also include `bot_commands: boolean` so startup skips `/api/bot-commands` when no visible bot commands exist.
- `{kind:"activity",conversation_id,account_id,username?,state,expires,draft?}`: transient bot progress for current readers. `username` names the sending bot; older servers omit it, so clients fall back to a generic label. `state` is working/idle; optional plain-text draft is provisional, bounded to 4,000 characters, expires after 30 seconds, and is never inserted into history.
- `{kind:"presence",online}`: authorized online account names; preserves existing message data.
- `{kind:"read",unread}`: updated unread metadata for the same username's connected devices.

The canonical frontend declarations and runtime guards are in `web/src/api/protocol.ts`; Rust serialization types are in `server/src/engine/models.rs`. Change both together. Unknown JSON is validated before entering application state. Malformed frames are ignored and malformed successful HTTP responses become explicit errors. The integration harness validates actual server frames with these same guards.

`/sudo /command [arguments]` uses the same outbound frame and acknowledgement.
It requires `/sudo` and `x:command.sudo` at global scope and elevates only the
wrapped command. Snapshots retain the caller's actual groups and permissions.
When the caller has the required contextual/global sudo grants, its `/sudo`
command descriptor includes optional `subcommands`: a list of ordinary command
descriptors available under elevation, excluding `/sudo` itself. Browser completion
uses this list for wrapped commands such as `/sudo /system configs`, without
advertising `/system` as directly available without its global command grant. Nested descriptors
do not themselves contain `subcommands`; revoking sudo removes this list.
Password commands recheck sudo authorization after asynchronous hashing.
The acknowledgement contains the wrapped command's result or error. `/sudo /room join room`
saves the caller's membership and room user grants and broadcasts updated snapshots.

Each message contains an optional boolean `markdown` (absent means plain text), `id`, `from`, nullable `to`, `text`, UTC epoch seconds in `time`, global monotonic `sequence`, `reactions` (reaction → usernames), nullable reply quote `{id,from,text,sequence}` (plus optional `media_id` for the first managed Markdown image in the quoted message), and mention usernames. Quotes stored before `sequence` was added report zero for it and cannot be paged to. JavaScript uses `Intl.DateTimeFormat` with the browser timezone for visible dates/times. IDs, mentions, and replies are server-generated/filtered; text remains UTF-8.

The browser serializes selective replies as Markdown blockquotes and answers in
one message body with `markdown: true`. Each excerpt starts with an author link
of the form `#message-<id>:<sequence>[:<offset>]`. The optional UTF-16 text offset
distinguishes repeated excerpts in the rendered source. The browser resolves
the links in the current conversation and highlights the matching excerpt.
The excerpts are plain text snapshots of selected rendered text. The browser
renders the author from the Markdown link as plain text in the reply header.
The server populates the top-level `reply` field for whole-message replies.
New quotes store up to 160 characters of literal text for plain messages or
rendered plain text for Markdown. Earlier snapshots are preserved.
Only Markdown originals can supply a quote thumbnail. Managed links titled
`media:svg` also qualify and set the optional boolean `media_svg` for SVG loading.
Thumbnail quotes omit image labels and retain surrounding text as plain text.
A thumbnail without a caption has empty text. An external image alone yields `Image`. The first managed image
may use a root-relative path or an absolute URL matching an explicit configured
origin and the deployment base path. Wildcard origins do not qualify. The client
loads the ID through its selected server and keeps the text if the image fails.
The optional `mention_all` boolean marks an authorized room-wide mention.
Individual targets stay in `mentions`.
Optional `from_bot` and `mentions_bot` booleans record registered bot
involvement when a message is appended. History retains these flags for browser
notification filters.
Older messages may omit these optional flags.

Room views contain stable `id`, `name`, `owner`, effective `permissions`, permitted
`commands`, filtered `members`, and up to 50 latest messages (1,000 tail messages globally per snapshot; some tails may be empty). Read grants govern
which views/messages/unread metadata appear; member lists have a separate grant.
Room views also report `is_member` for the current viewer independently of the
member list and `can_mention_all` for composer completion. They also report
`can_add_members`, `can_kick_members`, `can_rename_room`,
`can_leave_room`, and `can_delete_room` for the room update API.
`can_clean_history` includes the `/clean` command grant, cleanup action grant,
and effective age policy; it is false when cleanup is disabled.
Adding members also requires participant delegation rights. Leaving requires membership and is unavailable
to the owner. Private views report false for room management capabilities.

`POST /api/rooms/{id}` accepts `{"action":"add","username":"bob"}`,
`{"action":"kick","username":"bob"}`, `{"action":"rename","name":"support"}`,
`{"action":"leave"}`, or `{"action":"delete"}`. The ID is the stable room ID from the snapshot.
The server checks current permissions for every request. Kick and Leave
preserve the current ownership requirement. Delete requires `x:room.delete`,
removes the group and its retained history for everyone, and uses the same atomic
cleanup as `/room delete`. A successful response is
`{"ok":true}`. Room state changes arrive through the normal snapshot update.
`POST /api/rooms/{id}/cleanup` is a room-only, preview-first history cleanup API.
`{"action":"preview","age":"7d"}` returns `{preview,cutoff,messages,attachments}`.
A positive age accepts the `/clean` duration syntax; `-1` selects all history
and returns a null cutoff. Nothing is changed by a preview. The opaque preview
expires after five minutes and binds the caller, server instance, stable room ID,
cutoff, message/attachment counts, and content revision.
`{"action":"clear","preview":"..."}` deletes the reviewed match and returns
`{ok:true}`. Clear rechecks the session, read access, `/clean`, `x:history.clean`,
and `history.clean_min_age`. Changed history, expired/altered previews, or a token
from another account/room require a new preview. The cutoff stays fixed rather
than advancing with the clock. Deletion, attachment-reference cleanup, and audit
commit atomically through the existing history-cleanup path.

Send `{"values":{"notifications_muted_until":"1h"}}` to `POST /api/preferences`
to mute alerts for one hour from server time. The stored value is a decimal
Unix timestamp in seconds. A past deadline has no effect. A normal write to
`notifications_muted` clears the deadline, while a timed mute preserves the
existing indefinite mute setting.

`POST /api/preferences` also accepts `{"values":{},"pin_contact":"alice"}`
as a separate request. It starts an empty private conversation if needed and saves
the caller’s pin atomically, including self conversations. The target must be an
active visible contact. New chats require `w:private.create`; all pins require
private read access. No message is sent. The response is the normal preference
values/sync response.

`private_access` maps ordinary private views to stable IDs and exact effective
permissions/command lists. `private_permissions` and `private_commands` provide
the defaults for starting a new pair.
Su and explicitly authorized accounts see other private pairs as room-like
`@private:a:b` views, with the same history/read endpoints. `direct` contains up to 50 messages per private conversation involving the current account. `private_peers` is the persistent conversation directory, so conversations remain discoverable even when their snapshot tails are empty. Memberships/peers are loaded from server state on every login, independent of browser history.

`unread` is keyed by room name or `@direct:peer`. Each value has `count`, nullable first incoming unread sequence in `first`, latest sequence in `through`, oldest retained sequence in `oldest`, and content `revision`. Fetch the selected conversation in pages of at most 100 messages. Each room/private pair retains at most `max_messages` independently. `read` requires an existing retained sequence and only advances; own messages do not contribute to unread counts.

## History pages

`start` and `end` are inclusive **global message sequence numbers**, not array positions. Sequence gaps are normal. `before`/`after` are exclusive cursors; omit bounds for the latest page. `limit` defaults to 100 and accepts 1–100. `around` selects a page around a sequence (up to half a page before it); it cannot be combined with other bounds. `before` and `after` are mutually exclusive. Responses are always ascending.

Examples:

- `history?view=study&start=1000&end=1099`: read only the requested sequence range.
- `history?view=study&before=1000`: load the preceding page.
- `history?view=study&after=1099`: load the next page.
- `history?view=study&around=1000`: load a visible/unread anchor directly.
- `history?view=study&message_id=ID`: center a page at a retained message
  in this conversation. Combine with `limit=1` to look up that message.

Use the first/last returned sequence with `has_before`/`has_after` to continue. The server never returns more than 100 records even for a wide range. Large messages can shorten a page at a 1 MiB payload target (one oversized message is still returned so paging can progress). Invalid bounds return 400; concurrent content changes return 409, prompting a fresh page request. Storage and worker failures return 503, consistently with the bot API. Access/session/resource identity are rechecked after database I/O. A selected browser window retains at most 1,000 entries, evicts the opposite edge when scrolling, and reloads evicted pages when scrolling back. Message history is not persisted in browser storage.

## Synchronization rules

The initial WebSocket snapshot and HTTP resync are baselines and do not trigger desktop alerts. Subsequent conversation updates and live snapshots can notify about room mentions and incoming private messages. HTTP refreshes run on reconnect/focus/pageshow/online and becoming visible. A generation guard prevents a delayed HTTP response from overwriting a newer socket snapshot or a signed-out session.
Room-wide alerts require a new message sequence in the same room and viewer
membership. Edits and replayed messages do not trigger a room-wide alert.

History requests carry an abort signal and are accepted only for the current view and stable resource ID. Each page represents a coherent content revision; live updates may already be newer. Range-preserving retries stop after three attempts and report a refresh status rather than looping indefinitely. Live tails merge into the current window by ID; cleanup/reactions/gaps refresh the visible page around its anchor, never the complete retained history. Pure appends while browsing older pages advance metadata without moving the window. Read-only updates preserve message-array references to avoid re-rendering the transcript.

Command output is bounded to the last 200 entries in tab memory, scoped to the originating view. Refresh removes it. `/clear` removes local command output for the current view and preserves chat history. Ordinary sends clear the composer immediately and appear in a separate pending
list. Up to 16 message acknowledgements may overlap; commands remain exclusive.
Typing and completion stay available while requests are pending. Failed sends
retain their text and an Edit and resend action; uncertain disconnected sends
explicitly require inspecting history. No unacknowledged request is automatically
resent. Acknowledgements correlate by socket request ID and cannot clear a newer
draft or reply selection.

`online` lists active accounts with at least one authenticated WebSocket. Presence is
transient, counts multiple tabs/devices, updates on connect/disconnect, and resets
on restart. It is separate from the registered account directory in `users`.

`colors` maps account names to fixed palette names (`red` … `pink`) from each account's
`@global` `color` metadata. It covers the viewer, `users`, `private_peers`, visible
room members and names disclosed by included messages (authors, reply authors and
mentions). Each room view also carries `colors`, that room's overrides, limited to
the viewer, its visible members and names disclosed by its included messages.
Clients resolve a name as room override, then global color, then the default ink color.
Private conversations use global colors only. Older servers may omit either map.

Name color display is an account preference, off by default. HTTP clients request
color projections with `X-Chat-Name-Colors: 1` on `/api/me` and `/api/history`;
browser sockets opt in with `/ws?colors=1`. Without this opt-in, snapshots omit
`colors`/`color_version` and room color maps, and conversation/history responses
omit `name_colors`. The flag changes projection only and grants no permissions. The browser
waits for pending commands and messages to be acknowledged before replacing its socket subscription.
Colored and uncolored baseline buffers have separate cache entries. The default
browser metadata template stores no color directory; opted-in reads build it on
demand. Toggling display reconnects that browser's socket, while HTTP reads use
the current preference.

Opted-in history pages and browser conversation frames include
`name_colors: {version,values}`. `values` resolves each disclosed author, reply author
and mention to that conversation's room override or global color; `null` explicitly
means default ink. Private pages resolve global colors only. No unrelated account or
room color entries are included. These display projections do not change the saved
room overrides shown in Settings.

Opted-in snapshots include an opaque `color_version` that changes when the active color
directory changes (including account rename, disable/delete and room color removal),
and on server restart. Clients use supplemental `name_colors` only when its `version`
matches the snapshot, refresh cached history after version changes even when the
message revision is unchanged, and resynchronize on a mismatched live frame. Cache
merges retain colors only for names still disclosed by their message window. Older
servers may omit these fields; clients then use the snapshot color maps.

`POST /api/color` authenticates the browser session, enforces the browser origin and changes only
the caller's own account. Root writes follow account ownership and need no color grant. A room
override requires `w:account.color.own` or `w:account.color.any` in that room. The room
must exist and be readable; unknown or unreadable rooms
return the same not-found error. Validation and permission checks run before charging the
per-account profile-change budget shared with avatars (4 writes per 10 seconds). No-op
requests do not consume it. The browser previews swatches locally and saves only on Apply;
Cancel, Escape and outside dismissal discard the preview.
`/user set` and `/user reset` allow your own root color, your room color with
`color.own`, or members' room colors with `color.any`. Su can manage any color.
Other metadata writes remain su-only. Both color grants are invalid outside rooms.

`/retract message-id` deletes only the requesting author’s retained message in the
selected room or their private history. It increments the conversation revision
and clears quotes of that message in retained replies. Snapshots and history
resynchronization remove the message and quotes on other devices. Ordinary admins
follow the same ownership restriction. The `su` group has any-message retraction
and read grants; stdin can locate a retained message globally by ID.

`/debug on|off` is a read-only command requiring metadata permission; a successful acknowledgement
toggles message details locally in the requesting tab. It does not change persisted
state or expose messages outside the account’s authorized conversations.
`/sudo /debug on` also enables these details locally while both global sudo grants
remain valid; revoking either grant disables the elevated toggle.

Private messages include `private_id`, the stable original participant-pair ID.
Clients route messages by this ID, so authorized inspectors can reply without
changing a private conversation’s participants.

`/man [command|topic]` returns read-only manual text as a local notice. The text
uses Markdown headings, lists, tables, fenced examples, and inline code. Every
command reply shares a lazy Markdown renderer built from validated text nodes.
HTML remains literal, images are disabled, and only safe HTTP/HTTPS/mail links
are clickable. Structured JSON, history and credential wire text is preserved;
the browser formats metadata as per-user scope sections with value/source lists and configuration,
history and newly issued credential secrets in fenced code blocks. Bot credential
listings render structured metadata as labeled fields. User getters include effective
media defaults and resolve room overrides over global values. Global custom
values require account-level read authority; room-only readers see local custom
values and effective media/cleanup limits. `@all` in the key
position requests all metadata keys; in the user position it selects all users
in the selected scope. Explicit room scope arguments require `#name`. Plain acknowledgements and errors
are escaped to preserve literal user input.
Stdin displays the same readable source. Both group
assignments and individual permission updates use `/grant` and `/revoke`.
Policy commands use `@global` for the global scope; `@server` is accepted as a
legacy alias. `/permissions`, `/grant`, and `/revoke` notices use the same
structured text format as manuals. Command metadata includes optional string
`requirements` for documentation and completion; older snapshots may omit it.
This field describes action requirements and never authorizes an operation.

`account_access` contains the signed-in account’s stable ID, effective
account-scope permissions and target-authorized commands. Settings use the
permissions to enable username and password changes. `POST /api/account`
accepts `{"action":"rename","name":"new-name"}` or
`{"action":"change_password","old_password":"…","new_password":"…"}`
and returns `{"ok":true}` on success. A password change revokes other sessions
and keeps the current session.

## Bot API

V2 selects the machine contract with `Bot-Api-Version: 2` on every request and
socket upgrade. Shared chat operations use the browser paths and projections
above, with the worker’s operations and conversation scope applied on top;
writes retain message and command idempotency receipts. Bot-only provisioning,
native commands, verified source context, schema and machine object inspection
remain under `/api/bot/`. Snapshot shape and delta/resume semantics are shared,
and the filtered snapshot also carries `account`, `credential` and a compact
`conversations` summary. The complete contract and limits are in [Bots](bots.md)
and [the published schema](bot-v2.schema.json). Direct trusted bot access has the
production HTTP/WS exception specified in the bot guide.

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
New messages, replies and edits must contain content beyond whitespace, control
characters, Unicode default-ignorable characters, blank braille (U+2800) and the
object replacement placeholder (U+FFFC). The browser and server enforce this;
bot submissions use the same rule. Characters within accepted text are preserved.
Existing blank messages remain readable and are not migrated or removed.
They preserve message identity, original time, sequence, Markdown format,
reactions, and existing reply quotes, and recalculate mentions. An `edited`
boolean marks edited messages; absent values default to false. Changes persist
and are broadcast only to authorized conversation readers. Editing does not
create a new message or advance read cursors.

Browser snapshots additionally include `sync: {instance, revision}`. The instance
changes on server restart; revision monotonically combines state, presence and
read-cursor changes during that instance. Clients ignore an older full snapshot
from the same instance, preventing a queued WebSocket baseline from replacing a
newer HTTP refresh. A cached baseline retains its captured revision while its viewer-visible content is unchanged; unrelated room/session activity need not advance it. The validator accepts omitted sync metadata from older servers.
On page load the first authorized `/api/me` response is enough to mount the
selected room and render its tail. The browser sends the room from the URL so
the server fills its tail before other conversations consume the snapshot budget.
The startup GET passes the name-color projection in the query to avoid a
cross-origin preflight.
Browser HTTP caching can supply the body after an authorized 304. Missing account
preferences seed in the background, and older history can load after first paint.

Complete browser snapshots include an opaque `resume` checkpoint. The browser
offers it as `/ws?resume=...` on initial socket open and reconnect. The server
subscribes before checking the checkpoint against the current session, viewer,
metadata and name-color projection. It sends current presence, changed read
state and up to four changed conversation windows as deltas or replacement tails, followed by `{kind:"resumed"}`.
The browser treats those catch-up frames as baseline state and enables socket
actions after the marker. Changes committed after the capture arrive through
the live subscription. An unknown, evicted or incompatible checkpoint, or a
catch-up over 512 KiB, falls back to an authorized full snapshot. Checkpoints
are bounded by the server snapshot cache and expire on restart. Conversation
tails are complete replacements and can be applied more than once.

Reconnect checks `/api/session` for credential validity while the socket retries.
Focus resynchronization continues to use `/api/me`.

## Responsive history and reconnects

A selected conversation paints its authorized cached window immediately while
refreshing stale revisions in the background. Known retention edges and the
current snapshot tail remove expired/retracted rows and replace edited rows in
that preview before HTTP completes. Complete snapshot tails (matching both
retained sequence edges) need no redundant history request. Cached previews are
still subject to current conversation identity and read visibility.

Up to 32 conversation scroll positions retain a stable message sequence and
pixel offset. Returning to a conversation restores that anchor, while new
conversations keep the normal unread/bottom entry behavior. Retention or resource
replacement invalidates unavailable anchors. Explicit unread jumps still work.

Paging starts in the scrolling direction using a lookahead based on observed
request latency and scroll velocity, bounded to one to three viewport heights.
Only one history request is active at a time; existing window and global cache
budgets still apply. Composer sizing coalesces draft measurements once per frame
and caches styles until width, font or root-style changes.

After a disconnect, the session check and reconnect delay run concurrently.
Current 401 responses cancel retry; stale checks cannot log out a replacement
socket. Returning online or focusing a closed connection retries immediately,
without overlapping a socket that is already connecting.

## Browser metrics batches

Successful browser sign-in and account reads, including conditional account
reads returning `304`, advertise `X-Chat-Client-Metrics`. The value is two
comma-separated integers, the sampling percentage and first-batch delay in
seconds. `X-Chat-Client-Metrics-Series` advertises the supported version 2
series count. Clients cap their metric indices at this count and use the
previous 68-series limit when the header is absent. The API exposes both
headers to allowed UI origins.

`POST /api/drop` uses the selected server's base path, an allowed Origin and a
live browser session. It accepts the application client's versioned JSON
in a UTF-8 text body or as `application/json`. Version 1 uses `{v,id,rows}`
with the original 38 metrics and reports an unknown client. Version 2 uses
`{v,id,c,rows}`, with one integer client category `c` from 0 to 47.
Rows contain
strictly increasing metric indices and fixed-width count vectors.
`web/src/api/clientMetricSchema.ts` defines the indices and duration
buckets. A row may contain up to 256 observations and the batch may contain up
to 1,024 observations. The entire body is limited to 2 KiB and two seconds.

The independent receiver admits up to four concurrent requests, with limits of
32 per one-second window globally and eight per source address. It accepts at
most one new batch per account every 30 seconds and suppresses duplicate batch
IDs for that account for ten minutes. Successful submission and duplicate
delivery return `204`. Saturation returns `429`. Clients drop failed batches
and use fresh IDs for subsequent observations. This endpoint stores only
aggregate metrics and bounded, transient admission/deduplication state in
memory. A sampling percentage of zero disables intake. See
[Client metrics](cache.md#client-metrics) for coverage.

## Media uploads

All paths use `base_url`; requests use existing cookies and browser origin checks.
Allocation/completion/publication require `w:media.upload` plus read/send rights.
`conversation_id` may also be `@direct:username` to establish a first private pair.
The empty private directory and reservation commit together after validation and
quota/rate checks; rejected allocations leave no pair behind.

| Endpoint | Request | Response |
| --- | --- | --- |
| `GET /api/media/config` | Authenticated same-origin request | `{enabled,max_size}` |
| `GET /api/media?view=…` | Same view and read permission as history, optional `cursor`, `limit`, and `kind` | `{items,next_cursor}` |
| `POST /api/media/uploads` | `{conversation_id,filename,size,hints?}` | `{media_id,upload:{method:"PUT",url,headers,expires_in}}` |
| `POST /api/media/uploads/{id}/complete` | `{}` | `{media_id,path,filename,content_type,size}` |
| `POST /api/media/uploads/{id}/abandon` | `{}` | `{ok:true}`; marks an owned unpublished upload for cleanup |
| `GET /api/media/{id}/file` | Session plus current conversation read permission | 307 redirect to a 60-second signed GET; `no-store` |

The media list returns one item per attachment reference in a retained room or
direct message. It includes `media_id`, `filename`, `content_type`, `size`, `sender`,
`message_sequence`, `sent_at` (the message's Unix timestamp in seconds), and
`expires_at` (Unix seconds, or `null` for permanent files). It excludes expired
or unavailable attachments, library assets, and unpublished uploads. The
default page size is 30 eligible attachments, with a range of 1–100. Results
are newest first by message sequence and descending media ID within a message.
Pass the opaque `next_cursor` as `cursor` for older files. A null cursor means
the end of the list. Keep the same `kind` while paging. `kind=media` includes
image, video and audio MIME types. `kind=docs` includes other attachments.
Omitting `kind` (or using `kind=all`) returns both. Current conversation access is
checked on every request, including ETag revalidation. The browser loads the
recent media strip in Chat Info and loads documents when the Docs tab is opened.
The Docs tab and transcript open recognized PDFs in the scrollable media
dialog and render Markdown previews with raw HTML disabled. Recognized
text, source, and configuration files up to 1 MiB are decoded as UTF-8 and
displayed literally, including HTML source. For octet-stream uploads the viewer
uses common text extensions and filenames to offer a preview, then checks the
decoded content before displaying it.

The client sends the file directly to `upload.url` with the returned headers and
without chat cookies. The browser sets Content-Length from the selected file;
it must match the allocated size. Completion verifies storage and is idempotent;
a 100-second server budget sits below the 120-second browser timeout.
Storage failures/busy completion return 503, invalid uploads return 400. The PUT
URL admits a request for five minutes; the client transfer timeout is separately
15 minutes. The
client keeps a separate attachment preview/card and generates root-relative media
Markdown only when sending through the ordinary message path. These paths retain
the configured base path and remain usable after an origin change. A new server
instance clears unsent attachments and asks the user to attach the file again.
No upload automatically publishes a message. Managed references are derived from
canonical media paths in message text and persisted atomically; no new frame field
is required. Unbound uploads cannot be downloaded. Configuration/storage-worker
failures return 503; invalid allocations/completions return 400; unavailable media
returns 404; invalid sessions return 401; untrusted origins return 403.
See [Media uploads](media-uploads.md) for limits and privacy behavior.

Storage outages do not hide configured upload controls. Allocation authenticates
and validates the request, then performs a signed object HEAD with a three-second
timeout before reserving pending quota or issuing a URL. Connection failures and
storage server errors return HTTP 503: “Upload rejected: media storage is
unavailable. Try again later.” Authorization is rechecked after that I/O. The
probe needs no listing/write permission; missing-object 403/404 responses prove
reachability, while S3 still enforces actual PUT permissions and size constraints.

Use `POST /api/media/resolve` for attachment and avatar metadata and signed
links. Authorized attachment metadata includes the original filename after
expiry and object cleanup. Expired attachments yield no signed link and direct
file reads return 404. `GET /api/media/{id}/file?download=true` forces attachment
disposition. The default permits native recognized media playback.
Markdown link titles `media:audio`, `media:video`, `media:html`, and `media:svg`
are optional UI hints; the client verifies MIME with the resolver on click.

Browser media bytes are explicitly persisted by the application-scoped media worker
under canonical file URLs including API origin and deployment path, for both local
and remote APIs (playback/download queries share content). Each cached
read requires a valid bounded authorization lease from `POST /api/media/resolve`;
a valid lease avoids an authorization request, and a byte hit avoids an S3 GET.
Only full 200 responses are cached; hits refresh eviction recency, and ranges can
be served from a complete cached object. Ranges share the same read authorization lease. Targeted invalidations shorten
revocation latency; without one, cached reads can continue until lease expiry. Expired metadata stops cache reuse
with 410 and never fetches storage. Network redirects and storage remain `no-store`. See [Media uploads](media-uploads.md)
for bounds, full-object caching and initialization behavior.

## Personal media library

The browser uses the same session/origin checks and private media URLs as ordinary
attachments. `POST /api/media/uploads` also accepts `conversation_id: "@library"`
for a personal permanent raster image/GIF. This requires an active account and
respects global media size/quota/rate limits; conversation media/send permissions
are checked when sending. Completion atomically adds the initial ownership and
saved library entry. Repeated completion cannot add another charge or entry.
Ordinary expiring attachments cannot be converted through library actions.

- `GET /api/library?owned=false&recent=false&after=&limit=50` lists saved entries.
  `owned=true` lists ownerships, including assets hidden from the picker;
  `recent=true` selects the separately bounded recent list. Library/owned pages
  use the returned opaque `next_cursor` as `after`; `limit` accepts 1–100.
  All lists exclude unavailable/expired assets before pagination; hidden expired
  entries do not consume collection slots.
  Saved entries follow account-local collection order; new saves append. Their cursor is
  a nonnegative integer position encoded as a string. Ownership pages retain
  media-ID order and media-ID cursors. Invalid collection cursors return 400.
  Recents return one
  bounded list without a continuation cursor and grant no independent access.
- `GET /api/library?sections=true` returns `{library, recent}`, each with the
  page shape below. This batches the initial Collections and Recent reads into
  one authenticated request. Both sections use the same database snapshot and
  report the same usage and cleanup totals. The request cannot be combined with
  `owned`, `recent` or a nonempty `after`. Later collection pages use the
  ordinary list query.
- Responses contain `items`, `next_cursor` (string or null), account `usage` and
  `quota` in bytes, plus deployment `cleanup_bytes`, `cleanup_objects`,
  `oldest_cleanup` (Unix seconds or null), and `uploads_paused`. Cleanup budgets
  conservatively reserve tracked final/staging keys until deletion is confirmed;
  they do not measure the bucket's untracked objects.
- Each item contains `media_id`, `filename`, `content_type`, `size`, `available`,
  `owned`, `saved` and `owner_count`. The `remove` action remains idempotent for
  hidden unavailable entries.
- `POST /api/library/{id}` accepts `{action,source_conversation?,confirm_last?,before_id?,after_id?}`.
  Actions are `save` (borrow if owned, acquire-and-save if ownerless), `acquire`,
  `remove` (hide saved and recent entries), `release` (one's own
  ownership), `release_and_remove` (release ownership and hide saved and recent
  entries in one transaction), and administrator-only `delete` (global removal).
  Save/acquire require current saved/owned access or an authorized retained message. An
  explicit source is reauthorized; if omitted, current readable retained
  references are checked. A media ID alone grants no access.
- `move` changes only the caller's saved collection order. Supply `before_id`
  or `after_id` for a saved, available neighbor, or neither to move to the end.
  Supplying both is invalid. The source and anchor must belong to the caller's
  collection. Positions change in one transaction, serialized per account;
  repeating an already-applied move is a no-op. Recent usage, ownership, quota
  and S3 objects are unchanged. Account-targeted media notifications invalidate
  cached lists in other tabs/devices. Unavailable or missing anchors return 404.
- Success is `{ok:true}`. Final release without `confirm_last:true` returns 409
  and leaves ownership and library entries intact. Invalid quota/count limits
  return 400, unavailable or inaccessible assets return 404, and
  non-administrator global removal returns 403. Retry operations never duplicate
  an entry, charge or refund.

Removing a saved entry preserves ownership; releasing ownership preserves an
existing saved entry. Every owner pays the asset's full size once. The last
release refunds ownership quota and schedules expiry seven days after release,
including for assets referenced by messages. Before that deadline, an authorized
acquisition clears expiry and restores permanent ownership. Saving an ownerless
asset performs this acquisition atomically with collection insertion, including
for an already-saved borrower. Quota/entry-limit failures roll back both changes.
Saves of assets with owners remain borrowed; sending and message references do
not extend expiry. At expiry, reads, new references, saving and
acquisition are denied even before physical cleanup. Global removal atomically retires
the asset and refunds ownership quota, while background deletion can retry independently. Acquisition cannot resurrect a
retired asset. Retained messages remain in history.

Browser resolver results for library media include `library`, `unavailable`,
and account-local `saved` collection membership. Authorized saved users,
owners, and message readers can resolve placeholder metadata after retirement.
Retired assets yield no signed link, and direct `/file` reads return 404.
Bot v2 also exposes single-object `/api/media/{id}/info`, including retired metadata when
`include_expired=true` is authorized. The service worker requires a valid read lease and
rejects resolver results marked unavailable; existing leases can remain usable
until expiry if invalidation is missed. Scoped bot reads require a retained
reference in an allowed conversation and cannot inherit independent account
library access.

Browser sockets may emit `{"kind":"media","ids":["asset-id"]}` to invalidate
specific mounted media and open library lists. Omitted `ids` invalidate all read
leases. Asset IDs are sent only to the targeted account; global invalidations
omit IDs to avoid disclosing private objects. Frames disclose no owner or source
identifiers. Membership and ordinary ownership changes target that account's
devices; saving/acquisition, confirmed final release and global removal also refresh other viewers.
Disconnect invalidates read leases; mounted visible media resolve again.

## Object commands and upload hints

The command catalogue advertises `/user` and `/room` families. See [Commands](commands.md)
for scoped listing, metadata and lifecycle syntax. `/user get` returns a local JSON
notice shaped as `{username: {scope: {key: {value, source}}}}`.
The `@global` section appears only with account/global read authority; a room read
includes its `#name` section. Room-only readers receive effective room limits, but
no global section or account quota. Sources are `config`, `role`, `@global`, or `#name`. Account-wide quota appears
only under `@global`. A key filter applies to both sections. Other metadata is absent
from broadcast snapshots. The public avatar profile key is projected separately as `avatars`. Bulk writes
and grant changes return one acknowledgement only after an atomic commit.

Upload hints are an optional object with keys `filename`, `content-type`, `label`,
and `client`, with 1–256 printable ASCII bytes per value and no surrounding spaces.
Allocation rejects unknown/invalid hints before storage I/O. Accepted fields become
signed `x-amz-meta-client-*` headers in the upload ticket. Clients send every returned
header and never attach chat credentials. Final CopyObject replaces metadata with
these validated hints. All hints remain untrusted and have no authorization or
MIME/size/retention effects. Unicode hint values must be percent encoded.

`/clean age scope [--dry-run]` requires an explicit room/private/global scope.
Preview runs under the read-only command path, with identical authorization and
metadata cleanup limits but no audit, revision or database writes. Execution reports
Markdown counts of deleted messages and removed attachment references; S3 cleanup
and quota release follow confirmed asynchronous storage deletion.
All `/user set` writes (including bulk, removals and media metadata) require su.
Admins retain metadata inspection through `r:account.metadata`; write flags and
room policy management do not override the su-only mutation rule.

`history.clean_min_age` appears in metadata sections with its source and effective
value. Values `0` and `-1` mean disabled and unrestricted; positive values are
minimum message ages in seconds. Browser output formats positive ages as durations
and labels room values as `set here` or `inherited`; global values have no hints.
Global account metadata includes read-only `media.usage`, a decimal byte string
with source `computed`, using the same accounting as upload quota enforcement.
It requires global/account metadata read authority and never appears in room branches.
Source detail stays in the wire result. Cleanup accepts `-1` as an explicit all-history
request. Su/authorized sudo bypass command/action and cleanup-limit checks;
ordinary execution and previews use the same per-target metadata resolution.

`/user reset who key|@all [scope]` removes explicit metadata overrides in one
selected scope, atomically across bulk targets. Whole-root resets preserve
`preferences.*`; explicit preference set/reset commands are rejected even for su
and the console. It does not change credentials.
`/user reset who password new-password` is the explicit password-reset form,
using the existing asynchronous hashing, authority recheck and session revocation.

## User avatars

Snapshots include `avatars`, a username-to-image-URL map for visible identities.
Older servers may omit it. Only the global `avatar` metadata key is projected;
other metadata remains private. External URLs require HTTPS, no credentials or
controls, and at most 2048 bytes. Clients load external URLs only after the viewer
enables Load external avatars in Security (synced account preference, default off), with no
referrer. External bytes and pixels are not bounded by the server; opting in
permits requests to external hosts. Missing/failed images reserve no layout space;
a previously loaded frame stays visible while a replacement loads.

All avatar writes authenticate the current session and enforce browser origin
checks; they only update the caller's profile, independently of room upload grants.
General metadata commands retain their su requirement.

| Endpoint | Request | Response |
| --- | --- | --- |
| `POST /api/avatars` | `{url:"https://…"}` or `{url:null}` | `{ok:true}`; set or remove own avatar |
| `POST /api/avatars/uploads` | `{size,upload_id?}` (1 byte–2 MiB, optional canonical UUID) | Existing media upload ticket shape; same owned pending ID/size replays without another allocation |
| `POST /api/avatars/uploads/{id}/complete` | `{}` | `{ok:true,media_id,path}`; verify bytes and set own avatar |
| `GET /api/avatars/{id}/file` | Authenticated same-origin read | 307 to private, 60-second signed S3 GET; `no-store` |

Upload PUTs target staging `uploads/<id>` with the returned headers and no chat
cookies. Completion copies verified PNG/JPEG/WebP bytes to immutable
`avatars/<stable-account-id>/<id>` before updating metadata and broadcasting a
snapshot. The stored link `/api/avatars/<id>/file` is deployment-relative:
clients resolve it under their application base path. Active avatars have no
retention expiry. Replaced/removed avatars stop receiving new signed reads
immediately; already issued URLs expire within 60 seconds. Unreferenced objects
use the existing cleanup worker, staging grace, retries, quota and allocation
rate limits. No image bytes are stored in SQLite or streamed through chat. Reads
require a current active owner/profile reference and viewer visibility through
the directory, a readable room's members or retained authors, or readable
private peers/members/authors. The media worker privately caches immutable
avatar bytes under read leases. Profile changes invalidate known old avatar IDs;
logout/authority changes invalidate leases. Missed invalidations can leave
cached reads authorized until lease expiry. The browser supplies a generated
`upload_id`, replays an uncertain allocation with that same ID, and abandons the
known reservation on cancellation/failure. A different owner/size, completed,
expired or abandoned allocation cannot reuse the ID. Avatar allocation skips the
preliminary storage availability probe; PUT/completion report storage failures.
Completion retains its immutable-copy validation and post-I/O authorization
checks.

External avatar URLs require an exact host in server `avatar_hosts` (default empty).
Only HTTPS without userinfo is accepted; subdomains and suffix lookalikes do not
inherit allowance. Disallowed stored URLs are omitted from snapshots. Managed
avatar uploads remain available independently and retain the 2 MiB and image
type limits. The browser’s external-avatar preference still defaults off.

## Room avatars

Readable room entries may include `avatar`, a canonical `/api/avatars/<id>/file`
path. `POST /api/rooms/{room}/avatar/uploads` and
`POST /api/rooms/{room}/avatar/uploads/{id}/complete` use the same request and
response formats as user avatars. Both require `w:room.avatar` on the stable
room ID and read access to that room. Completion publishes the file and room
reference atomically and updates the room snapshot. `POST /api/rooms/{room}`
with `{action:"remove_avatar",avatar:"/api/avatars/<id>/file"}` requires the same
permission. It removes the selected image, returns success if it was already
removed, and returns 409 if another image is now selected. The avatar file endpoint
and `POST /api/media/resolve` authorize reads against the current room reference
and room read access. Clients evict the previous image when the reference changes.

Browser engine failures include `error`, `code` and `retryable` fields. Typed domain, snapshot, media,
avatar, session and history operations distinguish `invalid_request` (400),
`not_found` (404), `forbidden` (403), `conflict` (409), `unavailable` (503) and
`internal` (500). `overloaded` and `ordering_busy` return retryable 503.
`restart_required` and `push_disabled` return 503 with `retryable:false`.
Conflict and general unavailable responses allow retry. Private object
lookups conceal access failures as not found while preserving unavailable errors.
Production deployments at `/` use `__Host-chat_session`; other deployments use
`chat_session`. Requests with duplicate selected session cookies do not authenticate.
Successful `GET /api/me` and its 304 revalidations advertise the offline
deadline as `X-Chat-Session-Expires` in Unix seconds and a public session
identifier as `X-Chat-Session-Id`. Remembered sessions renew their online
cookie. An offline cache lease lasts for `server.offline_session_lease` after
online authentication, capped at the authenticated session's expiration.

Background replay uses the same authorization, projections and conversation
revisions as socket resume. The request's session identifier must match the
authenticated cookie. The worker receives up to four changed conversation tails
and read state, with a 64 KiB frame budget. With an exact cached baseline, the
worker may request compact deltas. Replacement tails cover other checkpoints.
Both frame types reflect edits and removals. A push can select one conversation
using `view`. Read state is also sent when cursors advance. Other conversations with pending history changes retain those changes and their unread coordinates for a later replay.
Checkpoints expire with the bounded server cache or a server
restart. Unsupported or stale checkpoints request a foreground refresh.
Signed-in devices revoked remotely receive `session_revoked` (401) while the
server retains a bounded revocation record.

Native v2 bot commands preserve domain failure classes: invalid arguments return
400, denied authority returns 403, conflicting state returns 409, and persistence
failures return retryable 503. Database diagnostics remain server-side. The v2
contract maps internal backend failures to its existing `unavailable` code.
Browser command frames and console output retain their existing text presentation;
error types are preserved inside the engine until those final boundaries.

Avatar mutations emit a browser-only `{ "kind": "avatar", "username": "alice",
"url": "https://example.com/avatar.png" }` profile update. `url: null` removes that
profile's avatar. Apply only that entry; preserve the loaded conversation windows.
Recipients must currently be able to see the account through the directory, room/
private membership or an authored message in readable retained history. Missing or
inaccessible profiles emit no frame. Bot sockets skip these events.
Self-service avatar changes and managed-avatar publication share a four-attempt
budget per stable account per ten seconds; unchanged values and repeated completion
of the current avatar do not spend it. Exhaustion returns retryable 429. Other
accounts keep independent capacity. Upload allocation retains its existing quotas.

Metadata changes send a baseline to affected viewers, including newly authorized and
revoked viewers. Unrelated clients may retain an older `policy_revision`; it describes
their last captured snapshot and is not a global notification sequence. Permission
checks always use current server authority. Bot credential changes can also emit
compact `bot_commands` invalidations for readable conversations without a baseline.

Browser plugin command discovery uses `GET /api/bot-commands` with session auth.
It returns `{conversations:[{conversation_id,bots}],next}` for accessible
conversations with visible bot commands, filtered by current viewer and bot
authority. Browser WebSocket `snapshot` and `resumed` baselines carry
`bot_commands: boolean` so clients skip startup fetches when no visible bot
commands exist; live `bot_commands` frames drive updates (and `empty: true`
clears the cache without an HTTP fetch), while idle fallback refreshes wait one
hour. Bot v2 `commands_response` catalogues stay cached for the worker's socket
lifetime until disconnect, access loss, or `commands_changed`; see
[Bots](bots.md#command-discovery).

Browser snapshots may include `bot_credentials:[{id,bot,label,kind}]` for `/bot`
credential completion. The list contains only credentials the viewer may manage
under global `/bot`, account credential and protected-su checks. `kind` is
`issuer` or `worker`; secrets and digests are omitted. Credential metadata changes
refresh authorized managers in addition to bot/owner audiences. Omitted fields
remain compatible with older servers.

Transient browser socket update failures preserve the connection and schedule an
authorized baseline retry on the next one-second maintenance tick. Presence and
command catalogue invalidations remain pending across recovery. Revoked/expired
credentials still close the connection; failed command admission returns a
correlated error so the client can retry. Connection, header and HTTP response
limits are documented in [Deployment](deployment.md#http-resource-limits).

## Live notifications

The browser socket sends transient `{kind:"notification",id,view,title,body}`
frames for eligible committed message appends. They are omitted from snapshots
and resume replay. The same server filter and mute preference govern Web Push.
The browser uses its own permission and foreground conversation to decide
whether to display a live frame.

Both paths use plain text rendered from Markdown, limited to 200 Unicode
scalar values plus an optional ellipsis. Web Push may include a top-level
`media_id` for the first managed Markdown image. Image-capable workers use
the matching active session's server and the regular authorized media cache.
PNG, JPEG, GIF, WebP and AVIF originals up to 2 MiB qualify. The worker
renders a static preview up to 640 × 360 and falls back to text if the
preview is unavailable within 2.5 seconds. Signed links stay out of pushes.

## Account preference synchronization

`pinned.<stable conversation ID>` stores pin order as a nonnegative safe integer
string, or `false` for an explicit unpin. New pins require conversation read access;
unpinning remains possible after access is lost. Equal ranks sort by stable
conversation ID. `{"values":{},"move_pin":{"id":"…","neighbor":"…","direction":"up"}}`
moves an existing pin one position among readable pinned conversations. Use
`"down"` to move it the other way. Both IDs must be pinned and readable, and the
server checks for changes to the requested neighbors before saving the order in
one update. Repeating an already-applied move leaves the order as saved. See
[Data](data.md#user-preferences) for migration and bounds.

Browser snapshots include `preferences`, a string map of the viewer's explicit
`@global` `preferences.*` metadata, with the prefix removed. Empty maps are valid;
older servers may omit the field. Preference keys and value ranges are listed in
[Data](data.md#user-preferences). The dedicated POST rejects unknown fields, keys,
invalid values and attempts to choose another account or scope. Preferences are
root-only and writable only through the authenticated account's self-service API;
su, sudo and console metadata commands cannot override or explicitly reset them.
Whole-root metadata resets preserve preferences. Origin and browser-session
checks apply. `null` removes a key; with `initialize:true`, existing values are
preserved and null entries leave missing keys unset.

Login imports local settings with `initialize:true` before mounting account
controls, then reloads the authoritative snapshot with the chosen name-color
projection. Per-key updates are coalesced, serialized and published only after
commit. The same-account metadata audience triggers updated snapshots on all
connected devices. Responses carry the ordinary snapshot `sync` stamp so a late
HTTP response cannot replace newer settings from a socket baseline. Failed writes
remain pending for retry with visible feedback; optimistic values do not overwrite
unrelated settings received from another device. Logout clears the active settings
session and ignores its late responses. Browser notification permission is never
requested by a remote settings update and never written back as an account choice.
Snapshots with `bot_status_preference: true` support syncing the bot status
toggle. With older servers, the browser stores the toggle locally for the
selected server and account.

## Display name profiles

Snapshots contain `display_names` (username → global display name),
`display_name_version`, and each room's sparse `display_names` overrides. Names
are limited to identities already disclosed by the directory, membership,
private peers or messages/replies/mentions. Unset names are omitted and clients
fall back to username. Display names do not replace protocol usernames.

History and conversation frames include `message_display_names:{version,values}`
for disclosed authors, quoted authors and mentions. Values are resolved for the
conversation; null restores username fallback. Versions change when the display
name directory changes or the process restarts. Clients ignore stale versions and
refresh paged profiles while preserving history. A committed display name edit
invalidates browser baselines, so other devices and viewers receive the update.

### Contact info

Browser snapshots include `user_groups`, a username-to-group-list map filtered
to the same visible identities as avatars. Clicking an author avatar or name
opens Contact Info in the conversation pane. Back restores the source chat.
Select a member row in Group Info to open that member's Contact Info and
return to Group Info with Back. Private-message entries in the sidebar open
the associated conversation.

Contact Info shows the display name, avatar, and online status. Select
`@username` to copy the handle, or **Message** to open a private chat. A new
private chat stays local until a message is sent. Sending uses the existing
`/tell` permission checks.
