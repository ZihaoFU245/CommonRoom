# Building an agent against v2

This guide describes the worker responsibilities and our recommended starting
point. [Bots](bots.md) and its [schema](bot-v2.schema.json) define the wire
contract. Keep models, tools and scheduling outside CommonRoom; the server owns
identity, scoped chat access and retained history.

For a shell-based bot on Linux or macOS, [ChatFS](chatfs.md) provides file reads and
launchers for the common chat operations. This guide covers workers that
connect to the API directly.

## Start with the reference worker

Every request and the socket upgrade carry `Bot-Api-Version: 2`.
`web/scripts/bot/agent.mjs` is a mention-only worker with a fixed reply. Replace
its `onMessage` body with a model call. `client.mjs` owns HTTP/WS, catch-up and
checkpoints; `contract.mjs` validates actual payloads against the published
schema. This separation makes transport behavior reusable without an agent
framework. Node 22.18+ and the project's locked development dependencies suffice.

Provision `/bot new helper #support` and `/bot token new helper issuer`, then
use the operator credential to issue a restricted expiring worker token through
`POST /api/bot/credentials`, then inject that secret as `BOT_TOKEN`. Never put it in code, URLs or logs.

```sh
rtk pnpm --dir web install --frozen-lockfile
# BOT_TOKEN is injected privately; CHAT_URL includes the hosting base path.
rtk proxy env CHAT_URL=http://127.0.0.1:3000/ node web/scripts/bot/agent.mjs
```

Use HTTPS/WSS through the proxy remotely. `BOT_STATE` selects a checkpoint file;
the default is `data/bot-agent-state.json`, or under `CHAT_DATA` when set.
The worker creates its parent directory privately. The existing `/data/` ignore
rule covers the default checkpoint and temporary replacements; keep custom paths
private and out of version control. A separately deployed worker uses its own
local data folder.
One worker owns one checkpoint. Files use mode `0600` and atomic rename, covering
process interruption rather than power-loss durability. Use a transactional,
fsynced worker store if stronger durability or multiple workers are required.

## Discover and consume input

`/api/me` returns the filtered browser snapshot, the account and both the browser projection and a compact readable conversation directory. Persist cursors
by **conversation ID**, never by room name. The reference baselines newly seen
IDs at `unread.through`, avoiding replies to old mentions. Set `replayHistory:true`
only for intentional retained-history processing. Rename preserves a cursor;
new/regranted identities use the selected baseline policy. Another account's
checkpoint is rejected.

The shared `/ws?delta=1` socket supplies browser snapshots, replacement
conversation projections and `conversation_delta` frames. A `?resume=` token
replays retained revisions when the server still has the checkpoint; otherwise
the worker receives a fresh snapshot. The reference worker applies replacement
tails and revision-matched deltas locally. It fetches ascending history pages
when a tail cannot cover the saved cursor, and reconnects for a fresh baseline
when the delta revision does not match. A possible retention gap calls
`onGap`. Global sequence gaps alone do not prove lost input. Durable worker
checkpoints are independent of socket resume and shared read acknowledgements.

`onMessage(message,{view,conversation,username,client})` runs sequentially for
incoming messages. Own messages are skipped by `author_id`. Advance the cursor
only after the handler succeeds. `POST /api/read` controls shared unread state and is
separate from this processing checkpoint. **Never call `/api/read` to acknowledge processing**: it changes the
human-facing unread badge for the whole account. Leave `read_ack` out of worker
credentials unless shared unread changes are intentional.

Edits/reactions/retractions change `content_revision` without advancing message
sequence. `onRevision({conversation,view,previous,revision,client})` runs when a
saved revision differs, even with no new input. Stateful workers should use it to
rescan retained history with a pinned `content_revision`, compare message IDs and
content with their own durable state, and cancel/update affected tasks. It can also
fire for sends; it is not a classified change event. Commit the worker's changes
before returning; failed callbacks leave the saved revision unchanged. The default
reference handler consumes new mentions only. A null unread entry defers that
conversation without resetting its checkpoint. Checkpoint format is version 2;
old checkpoints require deliberate reconciliation before replacement.

## Produce reliable output

Inside the handler, call `client.send(text,{replyTo,markdown,slot})`. Use a stable
slot per intended output from one input, such as `answer` or `tool-summary`.
The client saves the request/key before sending, saves its acknowledgement, then
commits the input cursor and retires that input's outbox in one checkpoint.
Recovery reuses the saved answer even if a repeated model call returns new text.
Stable IDs avoid destination-name races.

Unresolved sends stop at 23 hours, before the server's 24-hour deduplication
window expires. Inspect history and the pending request before resolving them;
automatically issuing a fresh key could duplicate output. Permission failures
with pending sends preserve the outbox for inspection. Removed input or an
inaccessible pending destination also stops for inspection. GET/read/desired-state
reaction operations have bounded retries; unavailable upstream responses back off.

Use `client.sendLong(text,options)` for long outputs; it preserves numbered part
slots and adds `[i/n]` continuation markers. Send an `activity` socket frame with
`state:"working"` while waiting on a model/tool, refresh it within 30 seconds, then
send `idle`. This ephemeral signal does not acknowledge or claim an input.

**Chat retries deduplicate delivery, not external effects.** External tools need
their own durable task IDs/retry policy. `client.taskId(slot)` returns a stable
conversation/input-message/slot identifier during `onMessage`; supply it to an
external idempotent API or durable execution ledger. It does not itself prevent
an effect. Include a worker-owned content revision in task policy when edits
should deliberately create a new operation. A chat receipt does
not make a payment, file write or other side effect exactly-once. We recommend
starting with one mention-triggered model call and one reply, then adding tool
budgets, deadlines, cancellation and bot-to-bot loop rules deliberately.

## Configuration and deployment

Workers own configuration. Advertise chat commands to inspect/change settings,
validate values locally and check verified source identity/ownership through
`/api/bot/message-context` before private commands. There is no `/bot config` socket RPC.
Each mention starts one decision turn: an agent may act, reply, or stay silent.
Include the current message's `from` username and `author_id` in model context.

Use a supervisor, private checkpoint storage and secret injection. Permanent
credential/contract errors stop the worker; inspect its state before restarting.
Run [Testing](testing.md), then check the real hostname/base path, credential
rotation, network interruption, restart and expired input. Log operational IDs
sparingly and omit message bodies, prompts and credentials.

V2 is the sole bot contract. Keep the published schema, worker and live contract
tests aligned when changing it; shared browser operations and bot-only routes
require the version header on every machine request.

## Advertise bot commands

Prefer structured mention commands (`@bot /command ...`) for any repeatable bot
action—help, status, model or configuration controls, run cancellation, and
domain-specific operations—and publish them to the server. Advertising commands
gives users instant, zero-latency autocomplete and usage hints in the browser
composer as soon as they type `@bot `, keeps deterministic actions out of the
model prompt, and lets the server hide `operator_only` commands from ordinary
members. Publish only commands the worker actually implements in that
conversation, with concise descriptions, accurate usage strings, and subcommands
(up to three levels). Route advertised commands to deterministic handlers before
model input, and verify the caller's identity and worker permissions before
making changes.

Every interactive v2 worker should register `{kind:"commands_ready"}` on its
socket after receiving the baseline snapshot and publish its command catalogue
in each `commands_response` (using the `commands_request` opaque ID). The server
caches published catalogues for the entire lifetime of the worker's WebSocket
with no periodic re-queries or `expires_in` TTL, and automatically clears them
when the worker disconnects. Whenever a worker's supported commands change at
runtime (for example after configuration, capability, or role changes), send
`{kind:"commands_changed"}` so the server refreshes its cache and pushes live
updates to connected browsers immediately. Return an empty `commands` array when
a conversation has no commands (empty catalogues produce no browser traffic; the
reference worker does this). The optional, separately supplied simpleBot demo
publishes its public and owner/admin control catalogue—separately from the
native server commands given to the model—and sends `commands_changed` after
configuration changes. Discovery requires no operator configuration grant. See
[Bots](bots.md#command-discovery) for limits, lifecycle and browser visibility.

### Interrupt an active run

For the web **Stop** button, opt in by including a fresh `run_id` in the
worker's activity and accept `interrupt` on the same socket. Route the
signal to the named run and apply worker policy using the server-provided
requester identity. The browser reports that the signal was queued. The
worker decides whether to stop, continue, or respond to the requester.
The reference worker does not opt in. See the [Stop signal contract](bots.md#opt-in-to-stop-signals).

Workers can also expose an advertised control such as `@helper /stop` for
keyboard use. Both entry points can call the same cancellation logic. Dispatch
a stop independently of the active turn so it can take effect while work is
in progress. Keep cancellation idempotent and scope it to a specific run. If
the worker stops, clear its draft with `idle` using the same `run_id`. An
already committed message or tool effect requires its own recovery action.

## Latency behavior

SimpleBot consumes socket baselines without fetching `/me` again. Ordinary
conversation notifications and periodic recovery still request a fresh directory.
For a known retained baseline with unchanged oldest sequence, the worker compares
the content-revision delta with a revision-pinned count of appended messages.
Each insertion increments revision once; every non-append mutation also advances
revision. Equal positive deltas prove an append-only interval, avoiding a full
rescan. Mixed edits, retention movement, restart, large backlogs and conflicts
fall back to retained-state reconciliation. Sequence gaps alone never establish
append-only behavior. Reconciliation reuses up to 1,000 new rows for admission.
Input revalidation and current server authorization remain in place.

Native command catalogues are prefetched with four background reads and cached
for up to 64 conversations by authenticated credential, server instance and policy revision.
Missing policy metadata keeps the legacy live-read behavior. Model preparation
still overlaps catalogue, history and workspace reads. Working activity begins
before validation/preparation; ordinary streamed answer text can appear as a
provisional draft while final messages retain durable outbox publication.

## Media and profile calls

Media/avatar/color calls use the shared browser paths documented in
[Bots](bots.md#media-and-profiles). Bearer tokens authenticate only registered
bot-capable paths; browser-only routes still reject them. These capabilities
accept expiring workers with explicit scopes or account-wide
scope (`conversations:null`); issuer tokens cannot call them. For worker media
uploads, issue `read`, `send`, `media_upload` and the target conversation IDs;
for downloads, `read` and the attachment conversation suffice. Explicit `profile`
authorizes own avatar/global color changes; room color changes additionally need
that room in scope. Account grants, quotas and ownership checks still apply.
The reference `BotApi.request` validates the added JSON payloads and responses.
Use `{method:"POST"}` without a body for completion/abandon requests. A file
request such as `api.request("media/ID/file")` (mapped to
`/api/media/ID/file`) returns the signed redirect URL;
fetch that URL separately without the bot Authorization header. PUT upload bytes
to the supplied storage URL with only its supplied upload headers. Do not store
signed URLs in messages; use the canonical `path` returned by completion.
