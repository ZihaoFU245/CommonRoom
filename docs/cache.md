# Server caches and system metrics

The server shares history storage across viewers and database connections. Cache
capacity does not multiply with reader-pool size. SQLite and PostgreSQL use the
same application caches; their database page/buffer caches are separate.

## Read reuse and committed writes

History pages are immutable shared buffers, keyed by conversation identity,
revision and range. Matching requests reuse bodies and at most two encoded JSON
ranges per page. Concurrent cold requests share a fill. A covered bounded
sequence interval can reuse a slice of a larger page without another query,
allocation of message bodies, or duplicate cache entry.

After a known committed native send is published, existing latest-page entries
are rebuilt from their cached messages plus the committed message. They keep
their requested count, byte budget and retention bounds. Historical ranges are
invalidated on appends because retention can remove rows outside the cached tail.
Edits/reactions replace affected immutable pages and carry unaffected pages to
the new revision. Previously returned responses keep their original immutable
content. Serialization sizing runs once for the changed message only when an
existing page needs it; cached sizes are reused for unchanged messages.

Edits/reactions preserve each cached user's unread count/first/retention
coordinates while advancing the revision. Read-cursor mismatches still miss;
appends use the existing SQL incremental-delta path. Metadata changes and
deletions retain conservative revision invalidation. Failed or unknown commits
never refresh caches. Identity/permission and database health are rechecked
before cached content is delivered.

Conversation attachment lists share a bounded cache of 128 serialized pages
and their ETags, filled on demand and keyed by stable conversation, cursor,
limit, and attachment kind. A conversation revision change or the earliest expiry in a page and its
lookahead makes that entry ineligible for reuse. Requests for the same
conversation are ordered with message writes, so a queued request can reuse a
completed fill. The server checks current access before serving a cached page
or 304.

The defaults are 32 MiB of conservative history accounting, 10,000 message
entries, 256 pages and 1,000 entries per conversation. Unread results default to
4,096 entries. Serialized snapshots default to 32 MiB and 128 entries by
account/profile and state, with authorization checks on reuse. Recent browser
baselines also serve as WebSocket checkpoints and share those same entry and
byte budgets. Each browser account retains up to four recent checkpoints.
Snapshot room hints are keyed by the visible conversation ID. Unknown or
unreadable hints reuse the default baseline.

Configure these application caches under `server.cache` in `config.json` on
either database backend; changes require restart. Omitted fields keep defaults:

```json
{
  "server": {
    "cache": {
      "history": {
        "max_bytes": "32m",
        "max_messages": 10000,
        "max_pages": 256,
        "per_conversation": 1000
      },
      "unread_entries": 4096,
      "snapshots": { "max_bytes": "32m", "max_entries": 128 }
    }
  }
}
```

History byte limits accept integer bytes or binary `k`/`m`/`g` units, from
4 KiB to 1 GiB; messages accept 4–100,000, pages 4–4,096, and per-conversation
entries 1–100,000. Unread entries accept 4–100,000. Snapshot byte limits accept
4 KiB–1 GiB and entries 1–4,096. The four history/unread shards each receive
one quarter of their respective global budgets, rounded down; shards cannot
borrow unused capacity. Recovery preserves configured limits.

Startup migrates the previous `database.history_cache` object to
`server.cache.history` and saves the normalized configuration. Specifying both
locations is rejected before configuration is rewritten. Other cache fields
retain defaults during migration. Duplicate JSON keys (including escaped spellings
of the same key) are rejected at every nesting level before migration or rewriting.

These are independent cache budgets, not total RSS caps. Response-held pages,
metadata templates, database caches and temporary allocations use additional
memory. Metadata authority templates retain their own internal bounds.

## Commands

```text
/system
/system configs
/system metrics
/system metrics --txt
```

All subcommands require a global `/system` command grant (included for su).
Use `/grant alice @global /system` to delegate read access. Stdin and authorized
`/sudo /system ...` are supported. Action grants alone do not enable commands. `/configs` is not executable. Its persisted
permission name remains readable for existing HEAD data, without authorizing any
new system command. Outputs are Markdown; configuration is fenced JSON and
metrics show uptime in days, hours, minutes and seconds. The report also includes
overall outcome/cache percentages, capacity utilization, cache behavior, ordering
waits and per-route latency tables. Both formats include
the complete raw counters and a Unix collection timestamp after the summaries,
including shard occupancy and per-route histogram buckets. The default report
formats these details as Markdown tables; `--txt` places the same information in
one plain-text code block for sharing or interval comparisons.
In the browser, metrics sections are collapsed by default and expand independently
through native disclosure controls. The title and hit-rate summary stay visible;
console and bot responses retain the complete Markdown report.

Bot command receipts retain the system authority used to issue a report. Both
replay and receipt lookup recheck that authority, so revoked command/sudo access cannot
retrieve an earlier report. The authority marker is stored in the receipt JSON.
SQLite uses v21 and PostgreSQL uses its independent v1 schema.

`/system configs` shows configuration only. `/system metrics` reports cumulative
operational counters since startup plus current occupancy and worker capacity.
Eviction and recovery do not reset counters. Simultaneous observations can differ
slightly because reporting does not stop traffic or acquire a global lock.

## Metrics

History page hit rate is `hits / (hits + misses)`. Requests that reuse a concurrent
fill count as hits. Counters describe cache/database-load attempts, not HTTP
success rates. A large around-message lookup may require more than one load.
An HTTP 304 counts under the route's `not_modified` counter. The history page
lookup for that request independently counts as a server cache hit or miss.
For a current workload, compare changes in counters between two reports rather
than relying only on lifetime averages. A zero denominator displays `n/a`.

| Counter | Meaning |
| --- | --- |
| `events.cold_misses` | No retained page for this conversation at the final lookup. Includes first reads and fully evicted caches. |
| `events.revision_misses` | Pages exist for the conversation, but none at the requested revision. |
| `events.range_misses` | The requested revision exists, but the requested range is not covered. |
| `events.coalesced_hits` | A hit after the fill coordinator rechecks the cache. |
| `events.subset_hits` | A bounded interval served from a larger cached page. |
| `events.tail_updates` | Existing tail pages refreshed after committed appends. |
| `events.updated_pages` | Cached pages rebuilt after committed appends/edits/reactions. |
| `events.carried_pages` | Unaffected page contents carried to a new edit/reaction revision. |
| `events.invalidated_pages` | Entries removed after a revision change or recovery. |
| `events.oversized_skips` | Entries too large for their shard's byte/message budget. |
| `events.stale_fills` | Late fills rejected because a newer conversation revision is cached. |
| `events.*_evictions` | Entries evicted for byte, message, page or per-conversation limits. When multiple limits apply, one reason is counted per removed entry. |
| `shard_stats` | Current pages/messages/bytes and effective limits for each shard. |
| `unread_hits`, `unread_misses` | Exact revision/read-cursor lookup results; these define unread hit rate. |
| `unread_full`, `unread_incremental` | Full versus incremental SQL calculations after misses; neither is an unread cache hit. |
| `unread_carried` | User entries whose valid unread result survived an edit/reaction. |
| Snapshot `hits`, `misses`, `coalesced` | Baseline reuse, new entries and reuse of an in-progress fill. |
| Snapshot `builds`, `failures`, `incomplete` | Completed builds, failed builds and partial baselines that were not retained. Cancelled builds are excluded. |
| Database pools | Open/idle/minimum/maximum sessions and completed checkout attempts, errors/timeouts, total/max acquisition microseconds. |
| Database `operations` | Successful/failed completed native history reads, write transactions and cursor advances. These are operation results, not per-statement profiling; acquisition failures and cancelled operations are excluded. |

Pool acquisition time includes checkout health checks and connection creation,
not just queue wait. Existing duration counters are reused; no extra statement
timing, profiling, tracing of message bodies, or per-user metric maps are added.
Collection uses integer counters while cache locks are already held and the
existing relaxed pool counters. Reports allocate/format only on command demand.
There is no periodic metrics task or automatic metrics logging.

Profile-only changes preserve authority templates and patch their cached avatar
values within the existing profile/byte budget. Serialized baselines still receive
a new delivery epoch, and their final authorization checks remain mandatory.
Policy, identity and membership changes invalidate authority templates normally.
Browser snapshots, conversation updates, and history share one lazily built
display-name directory and version. Metadata template invalidation also clears
that directory. Profile-only avatar and color changes preserve it.
See [Storage benchmarks](storage-benchmarks.md) for cache and engine-inspection
measurement procedures and work-count assertions.

## Admission and request metrics

The Server admission section reports configured job/HTTP limits, available job and
socket permits, active authenticated API reservations, and effective account/socket
limits. `admission.http` contains bounded lifetime counters:

- `connections`: accepted HTTP connections, current/peak active connections,
  connection errors and header/write timeouts. Upgraded WebSockets leave HTTP
  occupancy and are tracked by their separate socket permits. Connection errors
  include transport/protocol failures and timeout failures; timeout counts can overlap.
- `io_jobs`: accepted general jobs and current/peak retained job permits. A job
  stays active after HTTP cancellation until its accepted work completes. Console
  jobs also use this budget; internal recovery's direct reservation is reflected
  in available permits rather than these job counters.
- `rejections`: account HTTP, general I/O, password and socket capacity rejections.
  `socket_replacements` counts account/profile socket replacement. Password
  rejections share one counter across login, credential commands and stdin provisioning.
- `body_timeouts`, `body_rejections` and `request_timeouts`: absolute body deadlines,
  oversized/invalid body reads, and whole-request response-creation deadlines.
- `routes`: active/completed/cancelled requests, 304/4xx/5xx counts, completed total/max
  microseconds and nine non-cumulative latency buckets (<=0.5 ms, <=1 ms, <=5 ms,
  <=10 ms, <=50 ms, <=250 ms, <=1 s, <=5 s, >5 s). Labels use registered route patterns; unknown paths share
  `unmatched`. No user IDs, query strings, credentials or message bodies are stored.
  Time includes body receipt, admission, handlers and security checks, but excludes
  header receipt, response transfer and the bot error-envelope wrapper. WebSocket
  request timing ends at upgrade, not disconnection. HTTP status errors overlap
  timeout/rejection counters. Cancelled requests do not contribute completed timing.

Route counters and latency buckets use relaxed atomics. The route table is built
alongside browser/bot route registration and frozen before serving requests. Request
start performs an immutable lookup; completion/cancellation updates the retained
route counters directly. Neither path takes a metrics mutex or allocates a route
label. Report collection reads atomics without blocking these updates. Every product HTTP request
is counted; there is no sampling. Finer buckets add no extra atomic updates per
request: completion still increments exactly one bucket. Percentages, averages,
aggregate route statistics and p95 bounds are calculated only on report demand.
The ETag revalidation section splits successful conditional JSON GETs into
unchanged (304) and changed (200) responses, with separate latency buckets and
p95 bounds. Reuse rate divides 304s by those two outcomes. Authorization failures,
responses without ETags, and unconditional GETs do not enter this denominator.
The displayed p95 is the upper bound of the bucket containing the 95th percentile
(or `>5 s`), not an exact percentile. Empty denominators and maximum timings
without completed samples display `n/a`. A measured zero-duration sample still
displays `0.000 ms`. HTTP success means a completed non-4xx/5xx response; error percentages use completed responses,
while cancellation percentages use completed plus cancelled attempts. The overall
latency percentages use the histogram sample count. No interval timer, automatic
metrics log, unbounded sample list or per-user label is introduced. Concurrent
reports can observe different instants across counters, so fields such as completed counts and bucket sums can briefly
differ while traffic continues; they agree after the updates finish. Untouched
routes are omitted. Existing admission/cache locks retain their own responsibilities.

`ordering` reports completed permit-acquisition attempts, timeout count, and total/max
microseconds across conversation sets, metadata fences and audit permits, with
separate `conversations`, `metadata` and `audit` breakdowns. Total time
includes timed-out attempts. Cancelled acquisitions and authoritative recovery's
unbounded fence acquisition are excluded. These metrics measure pre-execution wait,
not transaction duration. Reports themselves occupy request/job capacity; current
occupancy is not expected to be zero while a report is collected.

Use deltas over a representative traffic interval. Low cache reuse alone does not
prove wasted work: writes, permission changes and cursor changes can require a fresh
snapshot even when its history pages are reused. No cache/pool increase is warranted
by a low reuse percentage without evictions, slow acquisition or observed latency.

The capacity summary includes current browser/bot socket utilization, tracked
HTTP/I/O peaks, and the highest history shard utilization for bytes, messages and
pages. Aggregate spare capacity can coexist with a full shard because shards do
not borrow budgets. Cache behavior reports eviction counts and miss-reason shares;
ordering summaries show average/maximum wait and timeout percentages. These values
are derived from existing counters only when the command runs. The report itself
occupies request/job capacity. Host CPU, process RSS and detailed S3 phase timings
are outside this report. Backend route timing includes awaited S3 work. The client
section reports selected browser workflows.

## Web Push metrics

The **Web Push** section in both report formats shows total and per-provider
requests for FCM (including Chromium's staging endpoint), APNs, and Mozilla.
Attempts count outbound HTTP requests as they start. Accepted requests returned
2xx. Failed requests include expired subscriptions (404 or 410), other HTTP
rejections, and transport failures. The success rate divides accepted requests
by completed requests and displays `n/a` before the first completion. Provider
acceptance confirms handoff. The server does not observe browser receipt or
notification display.

Event counters include queue admissions, queue drops, expiry before dispatch,
selection failures, and events without candidates. Recipient counters track
connected sessions, mute, other eligibility checks, and failures preparing or
revalidating a delivery. These counters count decisions per event or per
recipient session. Skips before the HTTP request do not contribute to the
provider success rate. The report uses process-lifetime counters without
subscription endpoints or account identifiers.

## Client metrics

The server sets the browser sampling percentage with
`server.client_metrics_sample_percent`. The default is 5% in production and
100% in debug. The browser chooses once per page load and applies the policy
when a successful account or sign-in response supplies it. **First events** show sample counts
and median/p95 bucket bounds for these milestones:

| Milestone | Timing |
| --- | --- |
| First chat display | Document open or first foreground activation to the first rendered conversation with messages or ready empty history. When the app opens on the conversation picker, timing starts at selection. |
| First chat after sign-in | Successful sign-in attempt started to first conversation display. When the picker opens first, timing starts at selection. |
| First chat image displayed | Opening the eligible conversation to a loaded managed image intersecting the viewport. |
| First sticker displayed | Opening the sticker picker or activating its Stickers tab to a loaded sticker thumbnail intersecting the viewport. |
| First message acknowledged | Submitting the first successful message to receiving its server acknowledgement. |
| First attachment ready | Selecting the first successfully uploaded file to the app marking it ready. |

Timing of user-triggered sends and uploads starts at the action, excluding
the time the user takes to initiate it. The display milestones use committed
chat UI and visible loaded images as browser-side markers. Empty histories
count toward chat display. Conversations without displayed media contribute
no image sample.

The browser also records upload
preparation, allocation, transfer, verification, and readiness, plus failure
stage, cancellation and coarse file-size bands (up to 1 MiB, up to 10 MiB,
larger). Chat timings cover first socket readiness and visible reconnects, with
handshake and initial synchronization timings. Ordinary message submissions
report acknowledgement, failure and interruption by disconnect.

**Failures by client** reports fixed categories for app rendering, uncaught
script and promise failures, bootstrap, API transport/status/schema errors,
socket failures, and failed workflow outcomes. Each accepted batch carries
one coarse combination of desktop/phone/tablet, Chromium/WebKit/Gecko, and
browser tab/installed app, with an unknown value per dimension. Engine and
device inference is best effort. Reports show coverage in batches and first
events with sample counts for each observed combination. An incident can
appear in more than one category, such as an API timeout during an upload.
Browser notifications about deferred resize callbacks count once per sampled
session and appear separately from uncaught script errors. Use the counts as
sampled observations rather than a count of affected users.

**Service worker push** counts sampled push events whose notification API call
resolved or rejected. The worker stores capped counts in the browser so they
survive tab closure and worker restarts. A later sampled page with the same
signed-in session drains them into its regular client batch. The encrypted
push carries the existing browser session ID to bind local counts to that
session. The metrics batch contains only counts and its normal coarse cohort.
Provider delivery without a worker event, including worker-free declarative
push, is outside these observations. An accepted Notification API call does
not confirm that the operating system displayed a banner.

History reports locally available conversation windows and fetched windows
committed to the view. Managed media reports cache-served and fetched responses,
their response-ready latency, and authorization lease hits, coalesced requests
and fresh resolutions. Managed eager image previews also report image load time
from source attachment and image load failures. Worker initialization and
audio/video playback report readiness and failures separately. Media configuration and status
track stored value hits, joined loads and fresh loads. Library reuse measures
requests sharing an in-flight load. Reuse percentages divide hits by observed
outcomes for each path. These counters describe app-managed reuse. Browser HTTP
revalidation is measured independently by the server's ETag counters.

Sampled tabs aggregate into bounded counters, combining worker outcomes with the
page batch. A dirty tab sends at most once per minute, with a first-batch delay
of about 60 seconds in production or two seconds in debug and a best-effort flush
when hidden. Browser shutdown, worker restart, missing credentials, concurrent
tabs, or an overloaded receiver can lose observations. There are no retry
queues, polling, dependencies, or account identifiers in telemetry payloads.
The batch carries counters and coarse categories without URLs, user agents,
error messages, or stack traces. Failures before the app can execute or submit
with a live session may go unreported.
The server keeps cumulative totals in memory without SQL, and displays them in
the **Client metrics** section of both report formats. The text format also
includes raw browser counters and buckets for comparisons. Receiver admission
statistics appear in that section. Requests to `/api/drop` are excluded from
the product HTTP route rollup.

**First events** splits first chat display timing by cached or network app
shell and reports sampled launch counts. The worker stores bounded sync
outcome counts for the active session, and a sampled tab includes them in its
next batch. **Background sync responses** counts server replays by shape and
records JSON body bytes before transport encoding. The server and client
counters measure different populations.
