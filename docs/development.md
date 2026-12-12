# Development

## Setup

Use Rust 1.94+ (edition 2024), Node 22.18+ with native TypeScript stripping, pnpm, and RTK. Install the web dependencies from the committed lockfile:

```sh
rtk pnpm --dir web install --frozen-lockfile
rtk cargo run --locked
```

Create accounts in the server's stdin console:

```text
/user new alice alice admin
/user new bob bob user
/room new demo
/room add alice #demo
/room add bob #demo
```

Run the web development server in another terminal:

```sh
rtk pnpm --dir web dev
```

Open http://localhost:5173. Vite proxies `/api` and `/ws` to the Rust listener at `127.0.0.1:3000`. Development uses plain WS; release assets use HTTPS/WSS. The default Vite proxy assumes root hosting. To verify a configured base path, serve the built UI with Nginx or adjust the development proxy.

To build the debug server and UI:

```sh
rtk proxy ./auto/build.sh debug
rtk proxy ./auto/debug.sh
```

`debug.sh` runs the existing Rust debug binary and previews `web/dist-debug/`
at http://127.0.0.1:5173, proxying the API/WebSocket to `127.0.0.1:3000`.
It defaults to SQLite with no S3 operations. Debug data and its generated
`config.json` live in the repository's `data/` directory.
Web Push is enabled by default. The script creates a private development key
at `data/debug-vapid.key` and reuses it across restarts. Set
`CHAT_VAPID_PRIVATE_KEY` or `CHAT_VAPID_SUBJECT` before starting debug to
override the development key or contact. Open the loopback UI and use
Settings → Notifications → Install to subscribe.
The debug server samples every authenticated browser page for client metrics.
An active debug page sends its first batch after about two seconds of buffered
activity, then at most once per minute.

```sh
rtk proxy ./auto/debug.sh
rtk proxy ./auto/debug.sh --network 100.101.102.103
rtk proxy ./auto/debug.sh --network devbox.example.ts.net
rtk proxy ./auto/debug.sh --with-s3
rtk proxy ./auto/debug.sh --with-postgres
rtk proxy ./auto/debug.sh --with-s3 --with-postgres
```

`--network HOST` binds the UI preview to `0.0.0.0:5173` and allows
`http://HOST:5173` as a browser origin. Use this machine's LAN/Tailscale IPv4
address or hostname, without a scheme or port, then open the printed URL on the
other device. Hostnames are also allowed through Vite's host check. The Rust API
stays on loopback behind the preview's API/WebSocket proxy. Without the flag,
the preview listens only on loopback. Allow TCP port 5173 through the host firewall
and any Tailscale access rules as needed.

Remote debug uses plain HTTP; browser features requiring a secure context, such
as service workers, are unavailable. The debug preview supplies the configured
origin for API GETs to that host when browsers omit both Origin and Fetch
Metadata. Explicit origin/metadata headers still pass through for backend
validation. On this HTTP UI, images/avatars/sticker thumbnails share a bounded
in-memory byte cache because service workers are unavailable. Warm remounts
reuse bounded read leases without an authorization or storage request; a page
reload starts a cold cache. Other media uses authenticated signed-link requests
and direct storage loads. Avatar upload IDs use `crypto.getRandomValues()` when
the secure-context-only `randomUUID()` is absent. With `--network HOST
--with-s3`, storage links point to `http://HOST:19000`. Start RustFS with the
matching `./auto/start-s3.sh --network HOST` in another terminal so that port is
reachable from the browser. Rebuild with `./auto/build.sh debug` after client
changes; `debug.sh` only runs existing artifacts.

Start dependencies in separate terminals before enabling them:

```sh
rtk proxy ./auto/start-s3.sh
rtk proxy ./auto/start-postgres.sh
```

`--with-s3` connects to an already-running local S3 service and prepares the
bucket/CORS settings. The optional RustFS helper requires `tmp/rustfs`; another
local S3 service can be started separately. `--with-postgres` connects to an
already-running database, defaulting to `postgresql://cr:pass@127.0.0.1:5432/devdb`;
`CHAT_DATABASE_URL` can override it. Debug never starts or stops either dependency.
Credentials remain environment-only. The Rust debug build defaults to development
mode; release builds are always production. Node is only used for the existing UI
preview. Ctrl+C or a service exiting stops chat and UI. It does not rebuild. Release
packaging uses `rtk proxy ./auto/build.sh release` and produces `./chatd` and
`./ui.tar.xz` (containing `dist/`).

All shell scripts live in `auto/` and locate the repository root themselves.
Run `rtk proxy ./auto/clean.sh` to remove `target/`, both UI bundles, Vite
caches, `./chatd`, `./ui.tar.xz`, and RustFS runtime files in `tmp/rustfs-local/`
(including local buckets). Stop running debug and RustFS processes first.
Cleaning preserves `tmp/rustfs`, other `tmp/` files, `data/`, installed
dependencies, lockfiles, and the PostgreSQL cluster in `pgdata/`.
Both build modes skip source checks and tests. Run `rtk proxy ./auto/check.sh`
separately before deploying.

Set `CHAT_DATA` to an isolated directory for experiments. Existing `data/` contains real account credentials, sessions, and private history; do not delete or modify it for tests. Tests create their own temporary folders. Stop a server before copying its entire data folder.

SQLite is the default. For PostgreSQL, select `database.backend=postgres` in
`config.json` and set `CHAT_DATABASE_URL` to an isolated database; see
[PostgreSQL](postgresql.md) for connection settings and the
built-in SQLite transfer. History, snapshots and browser/bot notification plans
await the typed SQLx storage interface. Use `App::inspect_engine` for owned
metadata capture/revalidation; it performs only memory checks while holding the
engine guard. Await database health and reads outside that guard, then revalidate
authority before delivery. Browser sends and `/reply`, `/edit`, `/react`, `/retract`,
`/clean` actions,
bot sends/reactions and read acknowledgements use conversation permits plus
`App::with_conversation` for short owned preparation/publication. They await storage
outside the engine guard while sharing a metadata fence. Administrative plans
acquire that fence exclusively and await native writes outside the engine guard.
Test-only command adapters bridge to production native writes and publication. Bootstrap/offline transfer and final pool draining retain the persistent
storage runtime; live queries and mutations await SQLx directly. Bulk history cleanup
counts outside conversation permits, then acquires matching conversation locks
before the shared metadata fence. Recheck every target revision and the full target
set before committing; changed plans retry at most three times. Keep deletion and
audit atomic. Audited deletions additionally hold the audit permit through
commit/publication; sends and cursors do not need that permit. No runtime belongs to a
connection, and pools drain before ownership locks are released.

Memory capture/publication first tries an uncontended engine guard on the async
task, falling back to blocking dispatch on contention. Never await with a guard.
Known durable publication failures schedule one full authoritative metadata/cursor
reload under the exclusive metadata fence. Validate and compile replacement state
before installing it, invalidate caches and broadcast resynchronization afterward.
Failed recovery stays unavailable; unknown commits, ownership loss and poisoned
locks must not enter this recovery path. Shutdown must drain queued recovery.

Read-only browser commands use owned plans. `/history`, elevated cleanup previews
and `/system` await native readers/statistics outside engine guards; memory-only
commands use the same capture/revalidation path. Sudo query phases elevate only
inside their synchronous guard and recheck authority before delivery. Avatar/color
updates use per-account ordering and atomic profile/media transactions. Accepted
attachment/avatar completions own the object mutex through commit/publication;
transport cancellation must not make a pending object available for finalization
again while its first database commit is still running.

Basic administrative mutations use `App::with_metadata` and an asynchronously
acquired exclusive metadata permit. The permit remains held through native commit
and publication, while the engine guard covers only preparation/publication.
`PendingMetadata` owns resolved target snapshots and serialized typed operations;
preparation restores the original memory state before returning. Only committed
deltas become visible. Publication must run even if final response authorization
fails after a session expires during database I/O.

Account metadata and room rename share pure plans with compatibility callers.
Credential commands hash before acquiring the native metadata permit and recheck
authority/identity afterward. Login/logout use `SessionWrite` for atomic session
and event persistence; accepted login work retains its attempt/password permits
through cancellation. Browser socket/session authentication checks native storage
health outside engine guards, then verifies the stable principal again. Presence
updates must remain memory-only.

Versioned bot credential/conversation mutations use owned metadata deltas and
retain accepted work through commit/publication. Bot source facts and receipt
lookup use reader leases, then recheck live credentials and target authority before
delivery. Socket authentication, activity and command discovery await health outside
engine guards; their final metadata/runtime checks are memory-only. Bot commands prepare owned effects and commit effect/outcome receipts in one
native transaction. Initial preparation uses a shared metadata permit; metadata
plans upgrade to an exclusive permit and message/history plans reacquire sorted
conversation permits, then reprepare and verify their targets. Only audited
history deletions acquire the audit permit. PostgreSQL locks the submitting
account before receipt replay/capacity checks and before any append counter or
conversation row. Replays publish no effect, rejected domain outcomes persist
without effects, and unavailable failures persist no terminal receipt.

Elevated message and cleanup commands use the same native operation paths as
ordinary browser writes. Each synchronous capture/preparation stage revalidates
session identity and sudo grants, installs authority only within that phase, then
restores compiled authorization before awaiting storage. Conversation permits
retain ordering through commit/publication; publication of committed work must
finish even after transport cancellation. Initial message lookup without a known
conversation holds no metadata permit, so later preparation must recheck sudo.

Console input is read on a blocking thread that holds no application/database
reference. A bounded channel dispatches accepted commands to native async plans;
credential secrets return only to stdout. Trusted stdin edits/retractions and
cleanup use the same message/history operations with the console principal,
without creating a synthetic account. Console direct sends/replies/reactions still
require a user account. Startup retention/media cleanup and shutdown checkpointing
also await native storage. Shutdown stops new admission, drains both general I/O
and password-only jobs through publication, then checkpoints without an engine
guard. The synchronous engine lock helpers are test-only.

## Server operation conventions

Server command adapters share `commands::Execution`; scoped validation remains in
the domain handlers. Run `rtk proxy python3 auto/command-reference.py --check`
alongside the server-only checks, and regenerate without `--check` after changing
the catalogue. The export mode does not initialize or open chat data.

HTTP admission captures a typed principal for request-local reuse. Accepted
`admission::spawn_io` jobs inherit it and retain their permits after cancellation.
Reuse must match engine, config and headers and must still perform native health
and final live credential checks. Browser socket heartbeats and transient activity
check ownership independently; commands recheck ownership in their native read or
commit operations. Pongs do no credential work.

Profile-only commits retain authority templates and update bounded cached avatar
values. They still advance delivery epochs. The profile-only classification
excludes identity, disabled state, session, credential, membership and policy
changes; those retain their operation-specific invalidation rules.

Test command adapters and bot send/reaction helpers prepare owned native writes,
bridge their async persistence once, and publish the committed result. They have no
working-message scratch state or separate message/history mutation dispatcher.
Synthetic console-authored seed messages remain test-only and use native pending
message persistence. Cache tests assert native carry-forward behavior and retain
independent SQL-oracle and stale-revision checks.

## Browser compatibility

The minimum supported Chrome version is 114. Safari, Firefox and Edge are
supported at their latest releases; older versions are best-effort. Production JavaScript and CSS targets
pin `chrome114` in Vite while preserving the other existing browser targets.
Build targets handle syntax, not missing runtime APIs. Feature-detect newer APIs
and keep fallbacks in focused helpers; do not infer support from the user agent.
Media promise settlement uses native `Promise.withResolvers()` where available
and the standard Promise constructor on Chrome 114.

All request cancellation/deadlines go through `api/requestAbort.ts`. It uses native
`AbortSignal.any` when available and `AbortController` forwarding on Chrome 114.
It owns timeout timers for consistent `TimeoutError` reasons and releases timers
and listeners in `finally`, after response bodies finish. ESLint rejects direct
`AbortSignal.any`/`timeout` calls elsewhere. The browser floor applies to the UI;
Node/Deno development and bot-worker requirements remain separate.

Noto Color Emoji renders emoji tiles and messages, using the COLRv1 or SVG source
supported by the engine. iOS WebKit uses the installed Apple Color Emoji face for
tiles and messages to avoid blank glyphs in downloaded color fonts. The
mixed-text Noto face excludes ordinary arrows, digits and spaces, so decorative
login text does not request an emoji font. The picker and
its catalogue load on demand. A blocking same-origin appearance
bootstrap applies the saved theme and font sizes before styles paint. Keep it
ahead of the stylesheet in the emitted HTML. Built-in palettes live in
`web/src/features/preferences/presetPalettes.ts`. Vite emits their semantic
tokens as CSS custom properties. The appearance bootstrap uses the active
sidebar token for the PWA window color. Custom palettes override the same
properties. Editable fields on
coarse pointers stay at least 16px. At normal zoom the chat shell follows the
VisualViewport's top offset and the conversation uses its visible height. The
sidebar keeps its layout height while the composer stays above the keyboard.
Pinch zoom leaves these dimensions unchanged.
The conversation list is the home screen on narrow viewports and short touch
viewports in landscape. A room link opens its conversation directly, and the
header back button returns to the list. Each conversation keeps its own
composer draft. This browser retains recent drafts per server and account
across reloads and excludes commands with secret arguments from disk.
With a mouse, select text in a writable conversation and choose the Reply
icon. The button is centered above the selection and stays clear of the mouse
pointer. Type in the message input and press Enter or select Save reply
to add the answer to the draft. The pen reopens an answer in the input. Repeat
with other excerpts, optionally add a note, then send all replies in one
message. Slash commands entered outside the answer editor run separately and
keep the staged replies. Sent excerpts use the same author header as
whole-message replies. Clicking one scrolls to the original passage and
highlights it with the message hover color after arrival. The message actions
menu also offers a whole-message reply.
Open message actions by right-clicking a message, holding its text with a
finger, or using the Context Menu key or Shift+F10 from a focused message.
Copy message copies the whole message. Select text opens the literal source
for native selection and copying. Back returns to the same conversation and
scroll position.

On desktop, hover over the middle quarter of the sidebar's right edge to reveal
the resize handle. Its arrow shows which way the sidebar can move. Drag the
handle or focus it and use the left and right arrow keys.
Home and End set the sidebar to its minimum and maximum. The sidebar starts at
280px and can range from 240px to 480px while leaving at least 360px for the chat
column. The browser remembers the chosen width.
Select the Settings gear at the bottom of the sidebar to open Profile & Settings in
the chat pane, using the same layout as conversation Info. Select the centered
avatar to enlarge it, or select the username to copy it. The Stickers row opens
the full collection beneath the profile header. The profile overview shows a
strip of owned sticker previews. The Stickers page arranges images in a
borderless waterfall at their original proportions. Select Add sticker to
upload. Right-click a sticker, press and hold, or press Shift+F10 to open its
actions. You can save a hidden owned sticker to the picker or delete it to
release ownership. The Media storage widget below the sticker previews shows
the account’s usage and quota. Use the pen by the profile avatar to change it,
or the pens in Account to edit your username and display name. Appearance
shows controls in rows. Its header reset restores the default theme, font
sizes, and custom palette after confirmation. Alias, Preferences,
Notifications, and Security open in the same pane.

Select the conversation title area to open its info. When the chat column is
at least 800px wide, Info slides in on the right and leaves the sidebar exposed.
The panel grows up to 760px wide while keeping at least 360px of chat visible.
The dimmed chat can still scroll. Click it or use the close button to slide
Info away. Smaller chat columns show Info as a full page. Rooms show member
rows and role badges when the member list is available. Select a member’s row to
open Contact info, then use Back to Group Info to return to the member list.
Use Message in Contact info or the member row’s chevron to open a private chat,
including with your own account. Select the @username in Contact info to copy it.
The pen icon renames
the room when permitted. Select a private peer’s photo to enlarge it. Medias shows
recent attachments. In Group Info, select the room avatar to enlarge it.
Right-click, press and hold, or press Shift+F10 to open its actions.
The room owner and users with `w:room.avatar` can upload or remove a photo.
Other viewers can open the same menu and see the permission prompt if they
choose Upload or Remove.
Upload opens a square crop dialog that closes after saving. Removing a photo
requires confirmation. The sidebar shows the photo and reveals `#` on hover.
On mobile, the avatar preview and upload dialog have a close cross at the top.
Click the dimmed area or press Escape to dismiss an Info popup. Media and
document previews have a close cross to the right of Download.
Select a media preview to open it, download it, or jump to the
message that shared it. Media and Docs opens the full Media gallery and Docs
list. Select an inline image attachment in the chat to open the same viewer.
Stickers in chat fit within 160 × 160 pixels and retain their original proportions.
Info also provides Settings rows for pinning and the conversation’s Notifications
and Appearance pages where available. Pin in chats is also available on contact profiles, including your own.
Pinning before the first message creates an empty private conversation and
saves its pin in one transaction; it sends no message. In Notifications, use the header reset
button and confirm to restore the conversation's global defaults. In Appearance,
use the pen to edit your room display name or name color, then use the checkmark
to save. The Appearance header reset restores your global defaults for those
settings. Room members can confirm Exit group after
transferring ownership if they own the room. Users with room deletion permission
(including owners) can choose Delete this Group and confirm permanent deletion
of the group and its history for everyone. Group Info places Clear chat, Exit group,
and Delete this Group together in that order, showing only permitted actions. Clear chat follows the server’s
`can_clean_history` capability, including whether the age policy disables cleanup.
Clear chat uses the existing cleanup grants and age limits: choose hours, days,
weeks, or all history, then Match messages to run a read-only preview. Changing
the range invalidates the preview. Clear messages is enabled only for a nonempty
match and deletes exactly that preview after confirmation; chat changes require
matching again. Filter dropdowns use viewport-positioned overlays so they can
extend beyond a small dialog without clipping, with keyboard and reduced-motion
support. Browser Back and Forward restore the
chat, info page, and settings subpages.
Rooms and private chats share one list. Below the pinned chats, the latest sent
or received message determines the order. Chats with no messages appear last in
alphabetical order by displayed name. Read and unread actions update the badge
without moving the chat.
Choose Move up or Move down from a pinned chat's chevron menu (long-press the
chat on mobile) to move it one position within the pinned group. Pins and their
order sync across devices through private account metadata with stable conversation
identities. Existing local pins import on login without overwriting server choices.
Manual unread marks remain local to the browser.
On mobile, a short chat list follows a downward swipe and settles back on
release. Longer lists scroll natively, and reduced motion disables the effect.
On narrow screens the Chats list uses taller rows with avatars on the left.
Rooms and private chats without an avatar use the first displayed character.
It shows the latest activity time and a plain-text preview when the message
is present in the snapshot tail. The newest available unread message takes
priority for the preview. Desktop rows show the name, icon and unread badge
on one line. Unread badges indicate the full count on both layouts.
Right-click a desktop chat, open its row chevron, or hold a mobile row to
open chat actions. A mobile long press highlights the row until the menu closes.
On mobile, swipe right on a chat row to mark it as read or left to mark it as
unread. Swipe either way on a message row to reply. Small and ambiguous diagonal
movements leave the row still. A clear horizontal swipe moves the row, while a
vertical start scrolls the list or conversation. The gesture keeps that
direction until release, and the viewport edges remain available for browser
navigation. The action icon fills at the threshold. The swipe distance at release
determines whether the action commits. A chat row returns to center before
updating its read state. While swiping to reply, the badge centers
on the visible part of the message. Swiping across a quote replies to the message
that contains it. Tapping the quote jumps to the quoted text.
Both actions are also available in the chat menu on desktop and mobile. Marking a chat as read
acknowledges its latest known message without opening it.
Pins and manual unread marks are saved per account and server in this browser.
A manual unread mark shows a blue dot on a chat with no unread messages and
clears when the chat opens. It leaves the server read cursor intact.
Row movement uses the short control timing and follows the system's
reduced-motion preference.
Browser Back and Forward follow the same navigation. The desktop sidebar gives
keyboard and mouse users immediate composer focus after conversation selection.
Touch users can hold a message to open its commands, reactions, and Copy
message. The reaction picker offers five quick emoji and a chevron that expands
a scrollable grid of smileys and people. The custom field accepts emoji or text.
Tapping a conversation leaves the composer unfocused on hybrid devices.
Use `focusControl` for scripted focus. It keeps text entry manual on narrow
viewports and touch devices, including touch interactions on hybrids. The room
title's pen icon explicitly starts text entry and focuses the name field. Dialogs
can still focus their container or a button. ESLint enforces the shared helper
for scripted focus and disallows field `autoFocus` in web components.
The same input policy makes mobile Return insert a newline. The Send button
submits the draft.
In the phone layout, Profile & Settings opens full-screen. The overview and its
sections are browser history entries, so Back and Forward work across those
screens. These screens use directional View Transitions when supported and
switch instantly with reduced motion.
Device checks should cover login focus, keyboard dismissal, rotation, safe areas,
message actions, and the picker with VoiceOver.

The Noto Color Emoji source faces come from Google Fonts'
[`NotoColorEmoji-Regular.ttf` at revision `142c8963`](https://github.com/google/fonts/blob/142c8963e7606b510c93a644c82a4c4cdeae6ef9/ofl/notocoloremoji/NotoColorEmoji-Regular.ttf).
To refresh them, use FontTools to save the full glyph set as WOFF2. Drop the
`SVG ` table for the COLRv1 face and the `COLR` and `CPAL` tables for the
OpenType-SVG face. Keep the upstream OFL in `web/public/assets/`. The build
does not fetch fonts. Split the SVG face's shared documents after conversion:

```sh
rtk proxy uv run --with fonttools --with brotli --with lxml python auto/split-emoji-svg.py INPUT.woff2 web/src/assets/NotoColorEmoji-SVG.woff2
```

This retains the complete glyph set, shaping tables and original SVG artwork.
Each glyph document includes its transitive shared definitions; Safari can paint
an emoji without parsing thousands of unrelated glyphs in the upstream document.

## Coding conventions

- Read [Architecture](architecture.md) before changing state ownership or module boundaries.
- Prefix commands you execute with RTK. Use `rtk proxy` for unsupported commands. Build/run scripts themselves contain ordinary commands; do not insert RTK into their bodies.
- Write application web code in `.ts`/`.tsx`. Keep strict null/index/optional-property checks, explicit return paths, switch fallthrough checks, and unused/unreachable-code checks enabled. Use `unknown` at JSON boundaries, validate it, then narrow to a protocol type. Avoid `any`, non-null assertions, unchecked protocol casts, `@ts-ignore`, and disabling checks to make a build pass.
- `pnpm --dir web typecheck` explicitly uses TypeScript 7 via the `@typescript/native` alias. The separate `typescript` 6 dependency supplies the supported compiler API for type-aware ESLint. Keep both lockfile versions compatible with their tooling; the default bare `tsc` executable belongs to the API dependency. ESLint rejects unsafe assignments/returns, unhandled promises, asynchronous callbacks used as void handlers, and non-null assertions. Handle promises with `await` or an explicit rejection handler; `void promise` does not bypass the rule.
- Declare component props and type DOM refs/events. Keep rendering components separate from connection, history, and command state. Prefer pure feature helpers and focused hooks.
- UI controls must use typed API operations and server-provided permissions or
  capability flags. Never construct or submit a slash command from a UI control
  or use the command catalogue to decide whether that control is available.
  Keep command parsing in the command interface. Commands and API operations can
  share domain logic and authorization checks on the server.
- Validate untrusted HTTP, socket and stored data at their owning boundary, then
  use the validated values in normal logic. Keep errors typed until the transport
  or UI action presents them. Catch only around the operation whose failure can
  actually be recovered; application callbacks must not enter network retry paths.
  Cleanup may preserve a primary error, but unexpected background failures must
  remain observable. Optional local storage goes through `api/browserStorage.ts`:
  security/quota errors use defaults, malformed JSON is discarded, and unrelated
  exceptions propagate. Do not wrap rendering or preference normalization in
  storage fallbacks.
- Preserve current UI conventions: the light theme uses background `#fcfcfc` and accent
  `#1924be`; the dark theme uses background `#070708` and accent `#878787`. Chat stays
  left-aligned with browser-local dates and Unicode message text. Themed surfaces read
  the palette custom properties at the top of `styles/base.css`; add a new color to `:root`
  and to `:root[data-theme="dark"]` rather than hardcoding it in a rule, then add the
  same token to `paletteTokens` and derive it in `features/preferences/palette.ts`. A
  custom palette writes every entry of that list as an inline property, so a token
  missing from it silently keeps the built-in value. Text drawn on `--accent` must use
  `--accent-label` or `--accent-contrast`, never `--ink`, so labels remain readable
  on each theme's accent fill.
- Small controls, settings reveals and menus use `controlMotion` from
  `web/src/features/preferences/motion.ts` (120 ms, ease-out). `applyAppearance`
  writes the matching CSS motion variables before rendering; the stylesheet keeps
  first-paint fallbacks. Message and content-preview motion retain their separate
  180 ms timing. Sticker-library additions, reordering, resizing and image fades
  use 120 ms; active drag reflow and drop use `reorderMotion` (180 ms).
  Deletion and its reflow retain their own 180 ms timing. Keep the lifted preview in its own top-layer popover:
  the transformed picker cannot own viewport-positioned drag geometry. Respect reduced motion and
  clean up animation controllers/listeners.
- Keep business permissions in the engine. Browser visibility/completion is not authorization. Keep all SQL, schemas, connection/session and COPY mechanics in the independent SQLite/PostgreSQL modules under `engine/database/`. Shared `engine/storage/` coordinates typed operations and committed publication; `engine/history/` owns shared caches. Avoid holding the engine read/write lock across `.await`.
- Cargo manifests forbid application unsafe code and ignored must-use values. Clippy rejects narrowing/sign-changing casts, `unwrap`/`expect`, explicit panic/unreachable/todo/debug macros. Return errors for invalid state and conversions. `unwrap`/`expect` are allowed only in test modules; deliberately injected panics need a local documented test allowance. Never recover a poisoned engine with `into_inner`; return unavailable and require a restart.
- Preserve password masking, session revocation, per-conversation retention, monotonically advancing read cursors, and tab-local command output. Never log credentials or message bodies.
- Preserve compatibility with existing HEAD-schema `data/`. Published schema changes need a version increment, explicit compatibility/rejection tests, rollback behavior, and an update to [Data](data.md). SQLite startup initializes new databases as v22 while holding the folder lock. `chatd migrate` reports that the schema is current for v22. The unique `entities_id` index enforces one entity per room/private conversation id, so metadata rename operations must remove old keys before inserting renamed keys. PostgreSQL is unused and unpublished: modify its independent current v1 schema directly, without historical WIP upgrades. Unsupported schema versions are rejected unchanged. Always maintain a read-only HEAD SQLite → current PostgreSQL transfer; PostgreSQL changes must not force a SQLite migration.
- Use `cargo fmt` and the web Prettier scripts. Update the relevant guides when paths, commands, protocol, configuration, or deployment behavior changes.

## Adding a feature

1. Put its persisted/wire model in `engine/models.rs` when needed.
2. Implement domain behavior in its owning engine module; route commands in `dispatch.rs` and register help/completion metadata in `server/src/commands.rs`.
3. Update `web/src/api/protocol.ts` types and runtime validators together with the Rust wire contract. Add/update contract checks in the integration harness.
4. Implement presentation in a component and stateful behavior in a focused hook; reuse the pure feature helpers.
5. Add tests for permissions, persistence failures, privacy, or synchronization risks introduced by the change. Run the checks in [Testing](testing.md).

The JavaScript files in `web/tests/` and `web/scripts/` are runtime test harnesses. Node loads the application's TypeScript helpers directly; fixtures intentionally include malformed/partial input. Production application source and Vite configuration are TypeScript and are checked before every web build.

## External agent development

Start with [Agent development](agent-development.md). The reference worker is
`web/scripts/bot/agent.mjs`; its client and tests use the existing Node/`ws`
development dependencies. It is independent of the browser UI. Extend its handler
with model/tool calls while preserving its outbox and cursor ordering. Keep the published v2 schema, worker and contract tests aligned.
Keep `Bot-Api-Version: 2` as the sole machine contract and negotiate it only on
registered bot-capable routes. Shared paths may accept a bearer credential, but
browser-only handlers must remain session-only. Expose machine capabilities
through explicit scope checks and shared services, never by letting a browser
cookie fall back when Authorization is present.

The debug WebSocket proxy disconnects paired streams when either peer ends its
TCP stream, avoiding late writes during navigation/logout. Transport failures
still use the normal Vite error reporting.

`auto/debug.sh --with-s3` uses local RustFS at `127.0.0.1:19000`, bucket
`commonroom-draft`, and `crm` / `dev-pass` development credentials.
`RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY` and `CHAT_S3_BUCKET` can override those
defaults. Start the service separately with `auto/start-s3.sh` or another local
S3 launcher. Run only one instance on those ports.
