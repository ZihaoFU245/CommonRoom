# Deployment

The instructions below default to SQLite. To use PostgreSQL, set
`database.backend` to `postgres` in `config.json`, put `CHAT_DATABASE_URL` in the
service environment, and follow [PostgreSQL](postgresql.md)
for initialization or transfer of an existing HEAD SQLite database. Retain the
local data folder for configuration and worker state; PostgreSQL requires its own
database backups in addition to that folder and the object store.

This guide takes a release build to a public HTTPS site: artifacts, first start,
configuration, a reverse proxy, and optional S3-compatible media storage.

Related docs: [Development](development.md) for the local loop, and
[Media uploads](media-uploads.md) for upload permissions, limits, and cleanup
internals. [Data](data.md) covers persistence and backups; [Bots](bots.md) and
[Agent development](agent-development.md) cover machine clients.

## Contents

- [Build](#build)
- [Install and first start](#install-and-first-start)
- [Configuration](#configuration)
- [Run as a service](#run-as-a-service)
- [Nginx](#nginx)
- [Cloudflare in front](#cloudflare-in-front)
- [Object storage](#object-storage)
- [External agent workers](#external-agent-workers)
- [Upgrades and backups](#upgrades-and-backups)
- [Post-deploy checks](#post-deploy-checks)
- [Troubleshooting](#troubleshooting)

## Build

A release consists of two artifacts:

| Artifact | Contains | Installed as |
| --- | --- | --- |
| `chatd` | Rust server binary | `/srv/commonroom/chatd` |
| `ui.tar.xz` | `web/dist/` | `/srv/commonroom/dist/` |

Build both from the repository:

```sh
rtk pnpm --dir web install
rtk proxy ./auto/check.sh
rtk pnpm --dir web build
rtk cargo build --release
rtk proxy cp target/release/chatd ./chatd
rtk proxy tar -cJf ui.tar.xz -C web dist
```

`rtk proxy ./auto/build.sh` is the one-shot release build: it installs dependencies and
produces `./chatd` and `./ui.tar.xz`. It skips source checks and tests, so run
`auto/check.sh` separately. On first use it generates missing lockfiles; later builds
use frozen/locked dependencies.

To build only the server, without Node or web assets:

```sh
rtk cargo build --release --locked
```

Debug builds (`rtk proxy ./auto/build.sh debug`) produce `target/debug/chatd` and
`web/dist-debug/`. `rtk proxy ./auto/debug.sh` serves the Vite preview on
`127.0.0.1:5173`, proxies `/api` and `/ws` to `127.0.0.1:3000`, and stops both
processes together. For LAN/Tailscale device debugging, use `--network HOST`; see
[Development](development.md). Debug builds are not for deployment.

The binary and UI can ship independently when their protocol versions match; a release
build pairs them. Static files come from Nginx, so the server does not need Node or
pnpm installed.

Publish hashed assets before switching the UI host to the new index, worker,
and `commonroom-build.json`. The latter reports the build installed on the UI
host, including when its users connect to a different API origin. The web app
stages code before offering a refresh. It reports an older separately hosted
server as a compatibility warning in place of the update prompt.
`GET /api/version` reports the server version and reads the UI fingerprint from
`dist/index.html` under the server's working directory. Set `CHAT_UI_INDEX` if
this endpoint should report a fingerprint from another directory.

## Install and first start

Create the install directory and extract the UI archive there:

```sh
mkdir -p /srv/commonroom
tar -xJf ui.tar.xz -C /srv/commonroom
```

Resulting layout:

```text
/srv/commonroom/
  chatd
  dist/
  data/          # created on first start
```

The first production start must configure allowed browser origins, because release
builds enforce HTTPS and origin checks:

```sh
./chatd --origin https://chat.example.com
```

Later starts need no variables: `./chatd`. `CHAT_ORIGIN` must be an HTTPS origin with no
path or trailing slash, or `*` to allow all HTTPS web clients.

Run `./chatd --help` for startup flags. Flags take precedence over their
environment equivalents, then saved configuration and defaults. Startup
persists effective server settings in `config.json`. Configuration that fails
validation is rejected before the server opens the database. Provide PostgreSQL
and object-storage credentials through the environment.

The listener defaults to `127.0.0.1:3000` and serves only `/api/` and `/ws`. For
development or a self-contained local install, both `config.json` and `chat.sqlite` live
in `./data` unless `--data-dir` (`CHAT_DATA`) or `--config` (`CHAT_CONFIG`) says
otherwise. On Linux production hosts, separate configuration from runtime state by placing
`config.json` and `chatd.env` in `/etc/chat` and the database in `/var/lib/chatd`. The
data directory is created on first start, set to mode `0700` on Unix, and holds
`chat.sqlite` (and `config.json` when `--config`/`CHAT_CONFIG` is not set). Only one
process may use a data folder at a time.

Release binaries always run with production security (HTTPS origins, secure cookies,
forwarded-header checks). Reusing an existing development data folder therefore requires
`CHAT_ORIGIN` once; the value is then saved.

Logs go to stdout. To keep the interactive console while logging to a file:

```sh
./chatd > chat.log 2>&1
```

Closing stdin leaves the web server running. `Ctrl+C` or `SIGTERM` stops it gracefully
and checkpoints SQLite. No account exists on first start: create the first admin from
the console with `/user new NAME PASSWORD admin` (see [Commands](commands.md)).

## Configuration

Settings are a JSON object in `data/config.json`. Stop the server before editing; values
are read at startup.

```json
{
  "production": true,
  "bind": "127.0.0.1:3000",
  "trust": "127.0.0.1",
  "set_real_ip_from": "X-Forwarded-For",
  "base_url": "/commonroom/",
  "origins": ["https://chat.example.com"],
  "max_users": 64,
  "max_rooms": 64,
  "max_messages": 1000
}
```

| Key | Default | Purpose |
| --- | --- | --- |
| `direct_bot_http` | `false` | Opt in to direct versioned bot HTTP only from a private/loopback `trust` peer. |
| `avatar_hosts` | `[]` | Exact canonical HTTPS avatar hosts; no wildcards, schemes, paths or ports. |
| `production` | `false` | Production security. Release binaries enforce it regardless. |
| `bind` | `127.0.0.1:3000` | HTTP listener for `/api/` and `/ws`; static files are not served here. |
| `trust` | `127.0.0.1` | The single proxy IP allowed to connect. Enforced in production. |
| `set_real_ip_from` | `"X-Forwarded-For"` | Header carrying the real client IP for login throttling; `null` disables it. |
| `base_url` | `"/"` | Path prefix for the API, WebSocket, and UI URLs. |
| `origins` | local dev origins (`localhost:5173`, `localhost:3000`) | Single allowlist for browser API/CORS and WebSocket access. Supports multiple exact origins or `["*"]`; HTTPS only in production. |
| `max_users` | `64` | Accounts, including disabled ones. |
| `max_rooms` | `64` | Rooms. |
| `max_messages` | `1000` | Retained messages per room and per private conversation; the oldest are evicted. |

`bind` is plain HTTP; terminate TLS at the proxy and keep the listener off public
interfaces.

`base_url` is a path, not a URL. `/commonroom/` produces `/commonroom/api/...`,
`/commonroom/ws`, and asset URLs under that prefix. Path segments may contain letters,
digits, `-`, and `_`; a missing trailing slash is added.

`trust` must be the proxy's exact IP as seen on the socket; forwarded headers cannot
override it. Configs written before the field existed use `127.0.0.1`.

`set_real_ip_from` names the header that carries the client IP. It is a header name, not
the Nginx directive of the same name. It accepts exactly one IPv4 or IPv6 address (a
malformed value, duplicate, or comma list rejects login with 400). IPv4-mapped
IPv6 addresses share one throttle bucket. The value is read at startup, so restart after
changing it.

`origins` entries are scheme, host, and optional port, never a path: use
`https://chat.example.com`, not `https://chat.example.com/commonroom/`. Production
requires HTTPS. All entries are preserved across restarts; none is a primary
origin. Use up to 32 entries, or `["*"]` to allow any supported web origin.
`CHAT_ORIGIN`, when set, replaces the entire saved list with that one origin
(or `*`); edit the list in `config.json` to configure multiple origins. The storage public origin must not be listed here; the server
refuses to start if one matches.

Limits are positive integers. Lowering an account or room limit preserves existing data
but blocks new creation until usage is below it. Lowering `max_messages` also trims
retained history at the next start. The in-memory page caches default to 1,000 entries per
conversation and 10,000 entries / 32 MiB globally, independently of `max_messages`.
Tune global cache budgets with `server.cache.history` and PostgreSQL idle
reclamation with `database.postgres_pool.idle_timeout_seconds`; see
[PostgreSQL](postgresql.md#runtime-and-backups). Hard
ceilings are 256 users, 1,024 rooms, and 1,000,000 retained messages; larger values are
rejected at startup.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `CHAT_DATA` | Data/database folder. Default `./data` (use `/var/lib/chatd` on Linux servers). |
| `CHAT_CONFIG` | Configuration file path. Default `<CHAT_DATA>/config.json` (use `/etc/chat/config.json` on Linux servers). |
| `CHAT_DATABASE_URL` | PostgreSQL connection secret, required only when the selected config sets `database.backend=postgres`; never saved. |
| `CHAT_ORIGIN` | One HTTPS origin or `*`. Required on first production start; replaces and saves the complete `origins` list. |
| `CHAT_BIND` | Listener address. Saved when overridden. |
| `CHAT_TRUST` | Proxy IP. Saved when overridden. |
| `CHAT_BASE_URL` | Path prefix. Saved when overridden. |
| `CHAT_PRODUCTION` | `1` enables production security in a debug build. Release builds are always production. |
| `RUST_LOG` | Log filter. Default `chat=info,tower_http=info`. |
| `CHAT_S3_*` | Object storage; see [Object storage](#object-storage). |

Environment values override saved settings. `bind`, `trust`, `base_url`, and `origin`
are written back to `config.json`. Release builds cannot be downgraded to
non-production, and pointing a fresh release build at old development data requires
`CHAT_ORIGIN` once.

Login throttling allows 10 failed attempts per client IP and 20 per username per minute. When a proxy hides client
IPs, see [Cloudflare in front](#cloudflare-in-front).

Unknown configuration keys, including keys within `media` and `s3`, stop startup
with an error so misspellings cannot silently change security settings. Startup
preserves the file and its formatting when normalized values are unchanged.
Changes are saved through an exclusive temporary file, synced before atomic
replacement; Unix also syncs the parent directory.

Login rejects malformed or repeated configured client-IP headers from the trusted
proxy with 400. The proxy must overwrite the header with one verified IP rather
than append a forwarding chain. Set `set_real_ip_from` to `null` when using socket
addresses directly. Failure windows are shared across connections and limit both
IP addresses and usernames; see [Protocol](protocol.md).

## Run as a service

On Linux, separate server configuration (`/etc/chat`) from variable database state
(`/var/lib/chatd`). A sample unit is provided in `deploy/chatd.service`:

```ini
[Unit]
Description=CommonRoom chat server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=chat
Group=chat
UMask=0077
EnvironmentFile=/etc/chat/chatd.env
ExecStart=/usr/local/bin/chatd serve --config /etc/chat/config.json --data-dir /var/lib/chatd
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/etc/chat /var/lib/chatd

[Install]
WantedBy=multi-user.target
```

Create the directories with appropriate ownership (`/etc/chat` writable by `chat` so
`chatd` can atomically persist normalized `config.json` updates; `/etc/chat/chatd.env`
root-owned `0600` for secrets read by systemd):

```sh
install -d -o chat -g chat -m 0750 /etc/chat
install -d -o chat -g chat -m 0700 /var/lib/chatd
```

`/etc/chat/chatd.env`, owned by root with mode `0600`:

```sh
CHAT_ORIGIN=https://chat.example.com
CHAT_CONFIG=/etc/chat/config.json
CHAT_DATA=/var/lib/chatd
# CHAT_DATABASE_URL=...
# CHAT_S3_ACCESS_KEY=...
# CHAT_S3_SECRET_KEY=...
# CHAT_VAPID_PRIVATE_KEY=...
# CHAT_VAPID_SUBJECT=...
```

Create `/etc/chat/chatd.env` before enabling the unit. To migrate an existing
self-contained `data/` deployment into this layout, stop `chatd`, move
`data/config.json` into `/etc/chat/config.json` (alongside `/etc/chat/chatd.env`), and
move the remaining files (`chat.sqlite` and any `-wal`/`-shm` files) into
`/var/lib/chatd/`. Under systemd stdin is `/dev/null`,
so the console is unavailable: provision accounts and bot tokens during an interactive
run, or after stopping the service, start the binary once with the same `--config` and
`--data-dir` to use the console. `systemctl stop` sends `SIGTERM`, which performs the
graceful shutdown. To export an offline backup into a self-contained `data/`-format
directory, stop the service and run:

```sh
chatd export --config /etc/chat/config.json --data-dir /var/lib/chatd /path/to/backup
```

## Nginx

`deploy/nginx.conf` is a location-only include for the UI paths. Put it inside an
existing HTTPS `server {}` block in `http {}`; that block owns certificates and the
HTTP-to-HTTPS redirect. Nginx does not allow `location` directly in `http`.

```nginx
server {
    listen 443 ssl;
    server_name chat.example.com;

    # TLS configuration...

    include /etc/nginx/snippets/commonroom.conf;
}
```

The sample assumes `/commonroom/` and assets in `/srv/commonroom/dist/`. If `base_url`
changes, update the location prefixes to match; if the install root changes, update the
`alias` paths.

The `/assets/` location caches Vite content-hashed files for one year with
`immutable`. HTML and `media-cache.js` use `max-age=0, stale-while-revalidate=7200`
so supporting caches can serve stale content while refreshing in the background.
Cloudflare must make HTML eligible for caching and respect this origin policy;
keep authenticated API paths excluded. Purge the HTML and worker when a deployment
must take effect immediately. Preserve the security headers in both static
locations when adapting the sample.
Publish hashed assets before the HTML and retain previous hashed assets while stale
HTML or existing tabs can still reference them, including lazy-loaded chunks.
The web build bundles Noto Color Emoji in `dist/assets/`, with separate WOFF2
files for COLRv1 and OpenType-SVG. Browsers select a supported format and fall
back to system emoji when needed. The existing asset location and same-origin
font policy serve both files.

### Paths and routing

- `/commonroom` redirects with 308 to `/commonroom/`, so relative asset URLs resolve.
- `proxy_pass` has no trailing slash, preserving the `/commonroom/` prefix the server
  expects.
- Only `/api/` and the exact `/ws` path reach the Rust listener; everything else is
  static. Unknown files return 404 rather than falling back to `index.html`.
- The API limit is `client_max_body_size 8k` because uploads bypass the server. The
  completion call may take up to `proxy_read_timeout 130s` while it talks to storage.
- WebSocket reads and sends time out after 90s, and buffering is off.

For root hosting (UI at `https://chat.example.com/`): set `base_url` to `"/"`, use
locations `/api/`, `/ws`, and `/`, and remove the prefix redirect. Keep `/api/` and
`/ws` more specific than `/`.

### Forwarded headers and trust

The release server rejects requests without `X-Forwarded-Proto: https`, except explicitly enabled direct
bot calls from the private trusted socket IP (`direct_bot_http`). The proxy must set all three headers on every
proxied path:

```nginx
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
proxy_set_header X-Forwarded-For $remote_addr;
```

Use `$remote_addr`, not `$proxy_add_x_forwarded_for`: appending keeps a client-supplied
value first, which the server cannot distinguish from a real proxy. If another trusted
proxy sits in front of Nginx, configure `ngx_http_realip_module` there and keep `trust`
pointing only at the socket peer Nginx actually sees.

Set `trust` to Nginx's address (loopback when Nginx is local), bind the Rust listener to
a private interface, and never expose it directly; it does not terminate TLS. A trusted
same-machine bot may call registered bot-capable paths over plain HTTP only with
`direct_bot_http` enabled. Browsers always need the forwarded HTTPS signal.

### Headers and previews

Backend responses carry HSTS, CSP, and secure, HttpOnly cookies scoped to `base_url`.
Nginx must supply the same protection for static files, which is why the sample adds
`Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`, and a CSP to
the asset location.

Keep the main document CSP strict: `script-src 'self'`, `style-src 'self'`,
`frame-src 'self'`, `frame-ancestors 'none'`, and no `unsafe-inline`. `img-src` must
allow remote and `data:` images for message content, and `font-src 'self' data:` is
needed by KaTeX. The UI also redirects HTTP to HTTPS and uses `wss://` on production
pages.

`markdown-frame.html` renders one message's Markdown HTML inside a sandboxed frame. It
is generated into both UI builds and must be deployed with the assets. It needs its own
location, placed before the general asset prefix:

- CSP allows inline scripts and styles only in that sandboxed document and sets
  `frame-ancestors 'self'`; do not apply the main app's `frame-ancestors 'none'` or
  script policy to it.
- Frame URLs are versioned, so it is cached `public, max-age=31536000, immutable`.
- It keeps a `default-src 'none'` baseline, allows only `data:` images, media, and
  fonts, and blocks connections and nested frames. Content arrives by one-shot
  `postMessage` with its own meta CSP and sandbox, so it still works without these
  headers, but the Nginx copy must not weaken them.

If storage is enabled, the static CSP must also name the storage origin; see [Storage
headers and CSP](#storage-headers-and-csp). Validate changes with `nginx -t` before
reloading.

## Cloudflare in front

Cloudflare terminates public TLS and forwards to Nginx through the tunnel; the Rust
listener stays private.

- Enable **Always Use HTTPS** for the hostname, and leave WebSockets enabled.
- Route the public hostname to Nginx over HTTPS. A tunnel preserves the request path, so
  keep `base_url` at `/commonroom/` and forward it unchanged.
- Do not cache `/api/*` or `/ws` (or their base-path equivalents). Signed media URLs are
  short-lived and private; a shared cache in front of the API or storage is not
  supported.
- Keep `trust` equal to Nginx's socket peer, and keep Nginx overwriting
  `X-Forwarded-For` with `$remote_addr`. The server still requires
  `X-Forwarded-Proto: https`, which Nginx sets from `$scheme`.
- With Cloudflare in front, `$remote_addr` at Nginx is a Cloudflare edge address.
  Configure `ngx_http_realip_module` with Cloudflare's published ranges only if
  per-client login throttling and logging matter; otherwise every user shares one IP for
  the 10-failures-per-minute IP limit. Never trust ranges you do not control.
- WebSocket clients reconnect after a tunnel restart and resynchronize instead of
  replaying missed events.

Run an end-to-end check on the public hostname, not only on the origin: HTTPS redirect,
WebSocket upgrade, and login. References: [Tunnel routing][cf-routing], [Tunnel
FAQ][cf-faq], [HTTP headers][cf-headers].

[cf-routing]: https://developers.cloudflare.com/tunnel/concepts/routing/
[cf-faq]: https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/
[cf-headers]: https://developers.cloudflare.com/fundamentals/reference/http-headers/

## Object storage

Media uploads are optional. Without storage configuration the site still runs but
uploads are unavailable. When configured, the browser uploads straight to a private,
S3-compatible bucket with short-lived presigned URLs; the chat server keeps metadata,
permissions, quotas, and cleanup. It never streams file bytes, so the server needs
reliable access to the bucket and the browser needs a reachable public endpoint.

AWS S3, Cloudflare R2, and self-hosted RustFS use the same adapter. Provider accounts are
not covered by the local test suite (only local RustFS is exercised), so verify a real
upload after any provider change. Permissions, limits, and the upload protocol are in
[Media uploads](media-uploads.md).

### How it fits

1. The browser asks the chat API for an upload slot.
2. The server reserves quota and returns a five-minute presigned `PUT` for
   `uploads/<id>`.
3. The browser uploads the exact declared size with
   `Content-Type: application/octet-stream`.
4. On completion the server checks the staging object, copies it to
   `media/<class>/<id>`, verifies size and type, and adds the message.
5. Reads redirect to a presigned `GET` valid for at most 60 seconds. No public bucket
   access or listing is used.

The server makes three storage calls per completion and runs up to 8 outbound storage
operations at once. Keep the API proxy timeout at 130s or more.

### Common setup

1. Create a private bucket. Do not enable public access, website hosting, or directory
   listing.
2. Create credentials that can `GetObject`, `PutObject`, and `DeleteObject` on
   `uploads/*`, `media/*`, and `avatars/*` in that bucket. Chat needs no bucket administration
   permission at runtime; bucket creation, CORS, and lifecycle rules are operator work.
3. Configure bucket CORS for browser uploads ([Bucket CORS](#bucket-cors)).
4. Set `s3.endpoint` (the server's route to storage). Set `public_endpoint` (the
   browser's route) only when it differs; it defaults to `endpoint`. In production the
   public endpoint must be HTTPS.
5. Give the server the access key and secret through the environment.
6. Add the public endpoint's origin to the UI's CSP ([Storage headers and
   CSP](#storage-headers-and-csp)).
7. Upload a file through the UI and verify it renders, downloads, and can be retracted.

The storage origin must differ from every explicit entry in `origins`; the server exits at startup
with `Media storage must use a separate origin from the chat application.` This keeps
chat cookies away from media responses and makes CSP scoping possible.

### Storage settings

Add an `s3` block to `data/config.json` (stop the server first):

```json
{
  "s3": {
    "endpoint": "https://s3.us-east-1.amazonaws.com",
    "public_endpoint": null,
    "bucket": "commonroom-media",
    "region": "us-east-1",
    "path_style": false
  }
}
```

| Key | Meaning |
| --- | --- |
| `endpoint` | Server-to-storage origin, e.g. `http://127.0.0.1:19000` for local RustFS. |
| `public_endpoint` | Browser-to-storage origin. Defaults to `endpoint`; HTTPS required in production. |
| `bucket` | Bucket name; no `/`, `?`, or `#`. |
| `region` | SigV4 region. Default `us-east-1`; R2 uses `auto`. |
| `path_style` | `true` puts the bucket in the URL path; `false` uses virtual-host style. Defaults to `true` when no saved setting exists, otherwise the saved value. |

Both endpoints must be origins: scheme and host, optional port, no credentials, query,
fragment, or path (except `/`). They must point at the same bucket. `public_endpoint`
must be HTTPS in production, and the server derives the bucket's public origin from it
for CSP headers.

| Variable | Meaning |
| --- | --- |
| `CHAT_S3_ACCESS_KEY` | Access key. Required when storage is enabled. |
| `CHAT_S3_SECRET_KEY` | Secret key. Required when storage is enabled. |
| `CHAT_S3_SESSION_TOKEN` | Optional temporary-credential token. |
| `CHAT_S3_ENDPOINT` | Overrides `s3.endpoint`. Setting it enables storage even without an `s3` block. |
| `CHAT_S3_PUBLIC_ENDPOINT` | Overrides `s3.public_endpoint`. |
| `CHAT_S3_BUCKET` | Overrides `s3.bucket`. |
| `CHAT_S3_REGION` | Overrides `s3.region`. |
| `CHAT_S3_PATH_STYLE` | `true` or `false`; overrides `s3.path_style`. |

Credentials are read only from the environment; instance and task roles and metadata
services are not used. `CHAT_S3_*` values override saved configuration for that process.
Media limits and retention (`media.max_size`, default 25 MiB; `media.max_age`, default 7
days; quotas) are separate from storage settings; see
[Media uploads](media-uploads.md).

For systemd, put `CHAT_S3_*` values in `/etc/chat.env`, not on a shell that only runs
`systemctl`.

### Bucket CORS

Browser uploads use presigned `PUT`, so the bucket must allow the UI origin. This is the
`PutBucketCors` rule set. Enter the same values in the R2 dashboard, or set the same rule
through the RustFS console or any S3 client:

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": ["https://chat.example.com"],
      "AllowedMethods": ["PUT", "GET", "HEAD"],
      "AllowedHeaders": [
        "content-type",
        "x-amz-meta-client-filename",
        "x-amz-meta-client-content-type",
        "x-amz-meta-client-label",
        "x-amz-meta-client-client"
      ],
      "ExposeHeaders": ["ETag"],
      "MaxAgeSeconds": 300
    }
  ]
}
```

Use the exact scheme, host, and port of the UI; a wildcard origin is not appropriate for
a private bucket. Completion is server-side and does not need CORS. R2 can take up to 30
seconds to propagate CORS changes.

### Provider comparison

| | AWS S3 | Cloudflare R2 | RustFS |
| --- | --- | --- | --- |
| `endpoint` | `https://s3.<region>.amazonaws.com` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` | internal origin, e.g. `http://127.0.0.1:19000` |
| `public_endpoint` | `https://<bucket>.s3.<region>.amazonaws.com` | same as `endpoint` (presigned URLs cannot use custom domains) | public HTTPS origin, e.g. `https://media.example.com` |
| `region` | bucket region | `auto` | `us-east-1` unless configured |
| `path_style` | `false` | `true` | `true` |
| Credentials | IAM access key | R2 API token | `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` |
| Lifecycle | S3 rules | prefix-based rules | where supported |

### Provider setup

#### AWS S3

1. Create a bucket in the target region with Block Public Access on and default
   encryption (SSE-S3) enabled. Do not require extra headers such as SSE-C; presigned
   URLs sign `content-type`, `content-length`, and accepted client hint headers.
2. Create an IAM principal for the server with this policy, scoped to the bucket:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
         "Resource": [
           "arn:aws:s3:::commonroom-media/uploads/*",
           "arn:aws:s3:::commonroom-media/media/*",
           "arn:aws:s3:::commonroom-media/avatars/*"
         ]
       }
     ]
   }
   ```

   `CopyObject` needs `GetObject` on the source and `PutObject` on the destination, both
   included above; `ListBucket` is not needed. A bucket policy that denies requests
   missing extra headers also breaks uploads.
3. Apply the CORS rule from [Bucket CORS](#bucket-cors).
4. Set `path_style` to `false`, `region` to the bucket region, and leave
   `public_endpoint` unset so it derives
   `https://<bucket>.s3.<region>.amazonaws.com`.
5. Export `CHAT_S3_ACCESS_KEY` and `CHAT_S3_SECRET_KEY` to the service.
6. Optionally add lifecycle rules for `uploads/` and `media/<N>d/` prefixes; see
   [Lifecycle rules](#lifecycle-rules).
7. Add `https://<bucket>.s3.<region>.amazonaws.com` to the UI CSP, then verify an
   upload.

#### Cloudflare R2

1. Create a private R2 bucket. Do not enable public access or an `r2.dev` domain.
2. Create an R2 API token with **Object Read & Write**, scoped to that bucket, and note
   the Access Key ID and Secret Access Key.
3. Configure:
   - `endpoint`: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`
   - `public_endpoint`: the same value. Presigned URLs work only on the S3 API host;
     custom domains cannot be used for them.
   - `region`: `auto`
   - `path_style`: `true`
4. Apply the CORS policy from [Bucket CORS](#bucket-cors): UI origin, `PUT`, `GET`,
   `HEAD`, and `content-type` plus `x-amz-meta-client-*`.
5. Add lifecycle rules per prefix if desired; R2 applies them asynchronously. Rules are
   prefix- and day-based, and object tags are not supported (chat does not use them).
6. Add `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` to the UI CSP and verify an
   upload and download.
7. Do not put a shared cache or CDN in front of the signed URL path.

Switching providers later means new credentials, CORS, lifecycle rules, and object
copies; objects do not move themselves.

#### RustFS

RustFS is an S3-compatible server you host yourself; use it when media must stay on your
infrastructure. The repository's `auto/start-s3.sh` starts a development instance; the
same binary runs in production with different paths and credentials.

1. Install the `rustfs` binary (or container) and give it a dedicated data directory,
   for example `/srv/rustfs/data`, owned by an unprivileged service user.
2. Start it bound to loopback, with credentials from the environment:

   ```sh
   RUSTFS_ACCESS_KEY=... RUSTFS_SECRET_KEY=... \
     rustfs server --address 127.0.0.1:19000 \
     --console-address 127.0.0.1:19001 /srv/rustfs/data
   ```

   Keep the console private, or disable it (`RUSTFS_CONSOLE_ENABLE=false`) when it is
   not needed. Never expose either port directly to the internet.
3. Terminate TLS for browsers on a separate hostname, for example
   `https://media.example.com`, and proxy it to `127.0.0.1:19000` with the original
   `Host`, path, and query string intact; presigned URLs sign them. Allow request bodies
   at least as large as `media.max_size`:

   ```nginx
   server {
       listen 443 ssl;
       server_name media.example.com;

       location / {
           proxy_pass http://127.0.0.1:19000;
           proxy_set_header Host $host;
           client_max_body_size 30m;
           add_header X-Content-Type-Options nosniff always;
       }
   }
   ```

   Do not enable a shared proxy cache here, and do not attach chat cookies to this host.
4. Create the private bucket and apply the CORS rule from [Bucket
   CORS](#bucket-cors) through the RustFS console or any S3 client. The server does not
   create or configure production buckets; its `--setup-local-s3` helper only accepts
   `http://127.0.0.1` and path-style access.
5. Configure chat with the internal endpoint, the public endpoint, path style, and the
   same credentials:

   ```json
   {
     "s3": {
       "endpoint": "http://127.0.0.1:19000",
       "public_endpoint": "https://media.example.com",
       "bucket": "commonroom-media",
       "region": "us-east-1",
       "path_style": true
     }
   }
   ```

   Export `CHAT_S3_ACCESS_KEY` and `CHAT_S3_SECRET_KEY` with the values RustFS was
   started with.
6. Add `https://media.example.com` to the UI CSP.
7. Back up the RustFS data directory together with SQLite. Both must describe the same
   point in time: stop chat and RustFS, or snapshot the volume, before copying.

The internal HTTP endpoint is loopback-only and is not the URL browsers see; production
requires the public endpoint to be HTTPS.

### Lifecycle rules

Chat sweeps expired and unreferenced tracked objects at startup and every 24
hours by default, with short retries for failed/incomplete sweeps. Saved
`media.cleanup_interval` overrides remain in effect. Serve `media-cache.js` from
the UI base path with JavaScript MIME and background revalidation (`max-age=0,
stale-while-revalidate=7200`, as in the supplied Nginx include); the worker
scope must cover the UI documents that load media. The UI worker caches
downloaded immutable attachment and managed-avatar bytes privately and reuses
bounded read authorization leases before reuse. Configure
`media.authorization_lease_seconds` (default 900); see [Media
uploads](media-uploads.md) for renewal and revocation semantics. Avatar
redirects and signed storage responses remain `no-store`; do not cache them at a
shared proxy. External URL avatars load only for viewers who enable them in
Security (default off). Keep its `connect-src` policy able to reach storage.

Chat deletes expired and retracted objects itself with retries. A bucket
lifecycle rule is a backstop for objects that outlive their metadata because a process
died mid-cleanup; it is asynchronous and rounds to days. Rules key off the prefix, not
object tags (R2 has no tags).

The final key encodes the retention class:

| Prefix | Contents |
| --- | --- |
| `uploads/` | Staging objects; cleanup deletes them once they are older than the pending TTL (default 24h). |
| `media/1d/`, `media/7d/`, ... | Whole-day metadata lifetimes, `media/<N>d/`. |
| `media/<N>s/` | Sub-day lifetimes such as `media/3600s/`. |
| `avatars/` | Permanent account avatar files; do not apply an expiry lifecycle rule. |
| `media/permanent/` | Permanent uploads and stable library object keys. |

Reasonable rules: expire `uploads/` after 1 day, `media/1d/` after 1 day, and
`media/7d/` after 7 days. Add one rule per whole-day class you actually use, never
expire a class sooner than the grant period it represents, and leave
`media/permanent/` alone. On versioned buckets also expire noncurrent versions, or
objects never disappear. Use a dedicated prefix (or bucket) per deployment.
Library objects keep their permanent-prefix key when the last owner releases
them. Chat schedules seven-day expiry in its database and deletes those objects
through its cleanup worker; prefix lifecycle rules do not enforce library grace
expiry. Reacquiring before the deadline cancels expiry without copying bytes.
On upgrade, startup assigns a fresh seven-day grace period to available ownerless
legacy stickers without an expiry. Repeated restarts preserve that deadline.

### Storage headers and CSP

The HTML document is served by Nginx, so its CSP must name the storage origin; the
server's CSP additions only cover API responses.

Edit the sample's `add_header Content-Security-Policy` lines in both general UI
and hashed-asset locations: append the public storage origin to both `connect-src 'self' wss://$http_host`
and `media-src 'self'`. `img-src` already allows `https:` and `blob:` for previews, so
images need no change. For AWS S3 the origin is
`https://<bucket>.s3.<region>.amazonaws.com`; for R2 it is
`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`; for RustFS it is your
`public_endpoint`.

Storage responses should be private and uncached, and must not be served from the chat
origin. Keep `X-Content-Type-Options: nosniff` on them (the sample RustFS proxy sets it),
never add chat cookies, and do not put a public CDN in front of presigned URLs. Keep the
bucket private: downloads use short-lived signed URLs tied to current access, and
retracting a message stops new URLs.

### Verify uploads

After configuring any provider:

- Sign in as a user who can upload in a room (or receives a grant), send an image, and
  confirm it renders inline and downloads.
- Retract it and confirm the message disappears; the worker deletes the object on its
  next pass.
- Upload a file just under and just over `media.max_size`, and confirm the failure is
  the size limit, not a storage error.
- Watch the log: storage outages warn and fail uploads with `Upload rejected: media
  storage is unavailable. Try again later.` while the rest of the site keeps working.
- Restart once and confirm the same bucket and configuration are picked up.

For a local RustFS instance, `rtk proxy node web/scripts/media-smoke.mjs` exercises
signing, CORS, upload, download, retraction, and a non-root base path. It needs
`tmp/rustfs`. Provider credentials, CORS, ingress limits, and lifecycle rules still need
a real bucket check; the local suite does not run against AWS or R2.

### Backups

Stop chat (and RustFS, if self-hosted) before copying, or snapshot consistently. Back up
the SQLite database and the bucket together: a database restored without its objects has
broken messages, and objects restored without the database have no permissions or
references. Do not copy `data/` while the server is running.

## Connecting a separately hosted web client

The UI build artifact (`ui.tar.xz`) includes an empty `dist/SERVER.txt`. When
empty, the web client defaults to its own origin and base path. To set a default
remote server for fresh browsers without rebuilding the UI, edit
`dist/SERVER.txt` to contain the server URL (for example
`https://chat.example.com/server`; blank lines and `#` comments are ignored).
`SERVER.txt` is only fetched when a browser has no cached session, prior login,
or manual server setting, so warm cached starts open immediately with zero
network wait and users who have signed in before keep their previously used
server even if `SERVER.txt` changes later. The login page’s gear button saves a
manual per-browser server URL override that always takes precedence; clearing
that field and saving resets the saved server so the next fresh load uses
`SERVER.txt` (or same origin when empty). The
server must use matching `base_url` (for example `base_url: "/server/"`). To
permit a UI at `https://ui.example.com`, include the
UI in `"origins": ["https://chat.example.com", "https://ui.example.com"]` in the
backend configuration and restart. This is an explicit credentialed browser access grant; use origins you
control. To accept any HTTPS web client, set `"origins": ["*"]` instead
(HTTP clients are also accepted in development). The server echoes the concrete
request Origin with credentials enabled; it never emits a literal CORS wildcard.
This trusts every supported website to use available session cookies, so use it
only when you intend that access. Opaque `null` origins remain rejected.

The Rust API response CSP includes every configured HTTPS/WSS origin (or
`https: wss:` for `*`); it does not govern the separately served HTML page.
The UI host’s CSP must allow the selected HTTPS API and WSS host in `connect-src`
and its media host in `media-src`. The supplied Nginx policy defaults to its own
host, so update both UI and hashed-asset policies for a separate backend. Preserve
Origin, Cookie, Set-Cookie, preflight headers, and the backend’s CORS response
headers through the reverse proxy. Cross-site sessions also require browser
permission for third-party cookies. Prefer hosts on the same site when that
permission is unavailable.

For another API origin, the UI's media worker batches read authorization through
`/api/media/resolve` with credentialed CORS. Valid read leases reuse cached
bytes without a network request. Byte-cache misses obtain a short-lived signed
storage URL in the same resolution and fetch it without credentials. Storage
receives no chat credentials. Storage CORS must allow the UI’s origin for
GET/HEAD reads and PUT uploads, including the documented upload headers. Storage
may use `*` for these credentialless requests when accepting arbitrary web
clients. Native downloads navigate through a UI-scoped worker route and share
cached bytes without buffering files in the UI. Local UI assets and the media
service worker remain on the UI host. Remote files share its bounded private
media cache using API-origin/deployment-scoped keys. Service workers require a
secure UI context (HTTPS or loopback). Managed files wait for worker control,
including after hard reload; startup or storage failures surface errors instead
of bypassing the cache. A plain HTTP debug UI without the service-worker API
uses a bounded tab-local image cache with read authorization leases; other media
resolves fresh authenticated signed links and loads storage directly. Image
bytes do not survive page reloads. The server's `production=false` mode already
allows HTTP API and public storage endpoints; production HTTPS and trusted-proxy
requirements remain enforced.

## Web Push

Set `CHAT_VAPID_PRIVATE_KEY` to a stable, unpadded base64url P-256 private
scalar, and `CHAT_VAPID_SUBJECT` to an operator contact such as
`mailto:chat-operator@example.com`. To generate a private value in a secure shell:

```sh
node -e 'console.log(require("node:crypto").generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" }).d)'
```

Keep this key in the server's secret environment. Replacing it requires clients
to unsubscribe and install again. Omit the private key to disable delivery.
The Rust server needs outbound HTTPS to `fcm.googleapis.com` for Chrome,
`*.push.apple.com` for Safari, and `updates.push.services.mozilla.com` for Firefox.
Chromium builds that use the legacy staging push service also need outbound
HTTPS to `jmt17.google.com`.
Serve the UI and its worker over HTTPS. The existing API proxy also serves the
notification subscription route, and the static UI includes the web app manifest.
Validate the VAPID private key and subject in staging before restarting a
deployment. A configured key with an invalid or missing subject prevents startup.

Opt in under Settings → Notifications on each device. In Safari on macOS and
Chrome on Android, open CommonRoom over HTTPS and choose Install. On iOS and
iPadOS 16.4 or later, add CommonRoom to the Home Screen, then open it from its
icon and choose Install. Install can request browser permission or reuse a
subscription for the current key. Replacing the VAPID key requires removing the
old subscription before installing again. Safari can use Declarative Web Push when its window
PushManager is available. Chrome uses the service-worker subscription.

Delivery stops on logout, session expiry, or revocation. The next sign-in
automatically reattaches a matching browser subscription after a successful
Install for the same account and browser profile. Uninstall clears this
opt-in. A subscription without a saved opt-in needs one Install.

Browser sessions expire after 12 hours by default. The sign-in prompt and
Settings → Security let the user opt into staying signed in. CommonRoom renews
remembered sessions during normal use with a rolling 400-day cookie. Clearing
browser data or leaving a browser unused beyond its cookie lifetime can require
sign-in again. The browser remembers the choice for that account and deployment.
Settings → Security → Signed-in devices lists the account's active sessions.
Signing out another device ends its server session and its background delivery.
The server routes new messages to Web Push when the subscribed session has no
connected chat tab. Delivery is best effort with a two-minute lifetime and an
in-memory queue. For each delivery the server checks that the message still
exists before sending its preview. Graceful and abrupt restarts can discard
queued alerts.

## Offline web app

Set `server.offline_session_lease` in `config.json` to change how long an
authenticated device can reopen saved private content offline. It defaults to
`"12h"` and accepts positive whole minutes, hours, or days such as `"7d"`.
The server caps the issued lease at the session's expiration. Changes take
effect after restart and are sent to devices on their next authentication.

After an online visit, the service worker stores the versioned production
app under its install scope. A complete cached build starts immediately and can
show the last authorized view while the session reconnects. A device revoked
remotely returns to the sign-in screen with the reason. Recent messages and
previously loaded history windows are saved separately for the current browser
session and server. Media
is readable offline once the app has cached its complete bytes and authorized
metadata. Unopened or evicted items may need a connection. An expired file or
session cannot be reopened from the offline cache.

The connection dot is red while offline, amber while connecting or reconnecting,
and green after chat sync is ready. The reader can stay open, and attempts to send
or change server data surface a connection error. An offline send keeps its
draft. The app reconnects when the network returns. Signing out clears access to
the saved session and its history.
Avoid using a shared browser profile for accounts that should have separate
local copies.

Settings → Storage shows combined media and offline-message usage and local hit
rates for this installation. Installations under different paths on the same
origin have separate media caches and limits. Subpath installations refill
media as it is opened.
The default combined limit is 256 MiB. The app reserves 24 MiB for offline
messages, including up to 8 MiB for the startup snapshot and 16 MiB for history.
Under pressure, media evicts least recently used files and offline history
evicts least recently used conversation histories. Browser quota and storage
pressure can further limit the available cache. Select Purge in the Usage row
and confirm to remove both caches from this device. The installed app and open
composer stay available, and later network activity can rebuild the caches.

Settings → Background Sync enables update checks by default and offers
opt-in message sync when the browser can run the worker. Settings →
Notifications offers a separate opt-in to sync on notification delivery.
In Chrome, install CommonRoom and launch the installed app to register periodic
checks. Chrome decides when registered checks run. Storage settings and normal
foreground sync are also available in a regular Chrome tab. Push still
displays the notification if synchronization fails, and foreground reconnect
always catches up. The worker checks for new builds with a small request. An
open app stages an available build and offers to refresh. Once the worker has
cached the complete build, the next normal reload or open uses it immediately,
even offline. A valid saved conversation can render while the server reconnects,
including when the browser fetched a fresh app shell. A saved theme is applied
before the app renders. Tabs already open continue running their loaded version
until they reload.

## External agent workers

Browser-only routes reject bearer headers; registered shared paths accept either a
browser session or a v2 worker selected by `Bot-Api-Version: 2`. Workers use the
shared media, avatar and color paths listed in
[Bots](bots.md#media-and-profiles). Message Markdown keeps canonical browser media
paths; machine retrieval uses the shared file endpoint or bot-only object
inspection route.

Agents use shared browser HTTP paths and `/ws`, which the existing `/api/` and
WebSocket locations already proxy. Keep `Authorization`, `Bot-Api-Version` and
`Idempotency-Key` headers intact, and
give each worker its own runtime directory, supervisor, secrets, and checkpoint store;
run one worker per checkpoint. Use a distinct bot account when its permissions differ
from other workers. The minimal worker and checkpoint contract are in
[Agent development](agent-development.md); scoped provisioning and retry guarantees are
in [Bots](bots.md).

## Upgrades and backups

Stop the service and back up the data folder before replacing the binary. Update
the service unit to point to `/srv/commonroom/chatd` and reload the systemd units
if the installed executable was previously named `chat`.

The server opens SQLite v22. To verify the schema or check stored data before
starting the service, use the commands in [Data](data.md#database-maintenance).

Exchange issuer tokens for expiring workers before making operational bot calls. Unpublished
PostgreSQL initializes its current v1 schema, including statement-level deletion
retention. This unpublished format is not deployed yet; fixes modify v1 directly,
without historical WIP upgrades. Older development v1 databases, including those
created by `release-v0.1.1`, require a fresh current database; see
[PostgreSQL compatibility](postgresql.md#unpublished-v1-compatibility). Unsupported schema markers are rejected unchanged.
The offline transfer always maps HEAD SQLite v22 to current PostgreSQL and leaves
the SQLite source unchanged. Back up the
database and object store consistently before replacing a deployment ([Data](data.md)).

For 0.3.2 to 0.4, stop the old process before starting the new one. Only one
process may use a data folder. Deploy the new binary and UI together and retain
the previous content-hashed assets through the rollout so already-open tabs can
still load their old chunks. Revalidate HTML and the stable worker URL. Keep the
pre-upgrade backup as the rollback baseline, then start the new version and run the
[post-deploy checks](#post-deploy-checks).

Hard ceilings remain 256 users, 1,024 rooms, and 1,000,000 retained messages; plan
storage and backups around them.

PostgreSQL defaults to 2–8 reader sessions, up to 8 writer sessions and one
dedicated ownership session. Tune `database.postgres_pool` to the host's connection
budget; see [PostgreSQL](postgresql.md#runtime-and-backups) for limits and an example.

## Post-deploy checks

- `http://` redirects to `https://`, and HSTS is present on the page and API responses.
- Login works, the session cookie is `Secure` and `HttpOnly`, and its path matches
  `base_url`.
- The UI loads assets and `markdown-frame.html` under the configured prefix; a message
  with Markdown renders without CSP errors.
- The WebSocket connects with `wss://` and reconnects after a server restart.
- If storage is enabled, an upload renders and downloads, and no file bytes pass through
  the chat origin.
- Configuration survives a restart: the values in `data/config.json` match the running
  setup.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Uploads fail with `Upload rejected: media storage is unavailable. Try again later.` | The server's `endpoint` is reachable, its TLS and DNS are valid, and the credentials can `GetObject` on `uploads/*`. The upload probe uses `uploads/.availability` and accepts 200, 403, or 404. |
| Browser reports a CORS error on the upload `PUT` | CORS `AllowedOrigins` matches the UI origin exactly, `PUT` is allowed, and `content-type` is in `AllowedHeaders`. On R2, allow up to 30 seconds for propagation. |
| `403 SignatureDoesNotMatch` on upload or download | A proxy rewrote the signed host, path, or query, or `public_endpoint` differs from the URL users open. Preserve `Host` and the raw request target. |
| Upload completion is rejected | The `PUT` did not finish or sent a different size; check that the storage proxy body limit is at least `media.max_size` (default 25 MiB) and that any provider ingress limit allows it. |
| Browser console reports a CSP violation for media | Add the public storage origin to `connect-src` and `media-src` in the Nginx asset location; backend headers do not apply to static files. |
| Logins are throttled for everyone at once | The server sees one client IP (a proxy or Cloudflare edge). Configure real-IP handling on Nginx and keep `trust` on the actual socket peer. The limits are 10 failures per IP and 20 per username per minute. Successful logins do not consume the allowance. Account failures also apply exponential backoff up to 32 seconds. |
| Login or API calls fail with a forwarded-header or origin error | `X-Forwarded-Proto` must be `https` (except direct bot calls from `trust`), and `origins` must match the browser origin without a path. |
| Assets or the WebSocket 404 after changing `base_url` | Update both the Nginx locations and `base_url`; they must agree, including the trailing slash. |

### Explicit direct bot HTTP

Production requires forwarded HTTPS for bot requests by default. For intentional
same-host/private bot access, set `direct_bot_http` to true or start with
`CHAT_DIRECT_BOT_HTTP=1` (`0` disables it). This requires a loopback/private `trust`
address and applies only to bearer requests on registered bot-capable paths
when the protocol header is absent. Explicit `X-Forwarded-Proto: http` is always rejected. Keep the
listener private and make the proxy overwrite `X-Forwarded-Proto` on every
request; enabling this mode is unsafe with a proxy that omits that header.

External avatar URLs are denied unless their exact hostname is listed in
`avatar_hosts`, for example `["www.gravatar.com"]`. Up to 32 canonical hosts are
accepted. Existing disallowed URLs remain stored but are hidden from snapshots;
managed image uploads do not need an external host allowance.

Deploy the rebuilt web bundle with backend changes that introduce compact avatar
profile frames. Existing open tabs obtain the new client when reloaded; normal
HTTP resynchronization continues to return the full current avatar directory.

## HTTP resource limits

The backend uses async tasks and bounded admission on both SQLite and PostgreSQL.
The optional `server` section in `config.json` controls capacity and deadlines:

```json
{
  "server": {
    "max_http_connections": 512,
    "http_per_account": 8,
    "io_jobs": 64,
    "password_jobs": 2,
    "browser_sockets": 128,
    "bot_sockets": 64,
    "sockets_per_account": 4,
    "header_timeout_seconds": 15,
    "body_timeout_seconds": 15,
    "write_timeout_seconds": 30,
    "request_timeout_seconds": 120,
    "ordering_timeout_seconds": 5
  }
}
```

Set `server.client_metrics_sample_percent` to a whole percentage from 0 to
100. For example, add `"client_metrics_sample_percent": 25` to the existing
`server` object to sample a quarter of browser page loads. The default is 5%
in production and 100% in debug mode. Zero disables browser collection and
batch intake. Restart the server after editing this setting. The browser
receives the policy on sign-in or when loading its account, and `/system configs`
shows the effective percentage.

Omitted fields retain these defaults. Changes require restart. Invalid or unknown
settings fail before database ownership/bootstrap and configuration normalization.
Capacity ranges are 1–16,384 HTTP connections, 1–256 concurrent API requests per
account, 1–4,096 general jobs, 1–32 password jobs, 1–4,096 sockets per browser/bot
pool, and 1–64 sockets per account **per socket profile**. Header/body/ordering
deadlines are 1–120 seconds, socket-write deadlines 1–300 seconds, and request
deadlines 110–300 seconds. The request minimum leaves room for media completion's
100-second deadline. These are resource budgets, not promised throughput.

HTTP capacity includes idle keepalive connections, but excludes sockets after
WebSocket upgrade; upgraded connections use the browser/bot limits. Full HTTP
capacity pauses accept rather than allocating unbounded tasks. Authenticated API
admission returns 429 when the account budget is full. General-job and password
capacity reject overload with 503 rather than queuing an unbounded backlog.
Login uses its own password budget. The oldest socket for an account/profile is
replaced when that account's socket limit is reached.

Each HTTP/1 header block has an absolute header deadline. Browser request bodies
are bounded to 4 KiB. Bot v2 allows 64 KiB for `/api/messages` and native command POST requests and 32 KiB for other machine requests. Bodies are read under an absolute body
deadline, including bytes sent slowly but continuously. Rejected/incomplete bodies close the HTTP connection.
The request deadline covers body reading, admission and handler work through
response creation; body/header/request deadline failures return 408 when a response
can still be sent. It does not measure complete response delivery. A pending socket
write/flush/shutdown also has a deadline, so a peer that stops reading cannot retain
an HTTP connection indefinitely once socket buffers fill. Successful writes reset
that write deadline. WebSockets retain their own heartbeat, idle and send deadlines.

Conversation, metadata and audit permit acquisitions use the ordering deadline;
timeouts release partial reservations and return retryable unavailable failures
before mutation commit. Known committed-state recovery waits for its exclusive
fence without this deadline. Accepted durable writes retain their capacity through
commit/publication even after a request timeout or client disconnect. A timeout does
not prove that a write failed. Shutdown drains the configured job budgets before
checkpointing.

The listener serves HTTP/1.1; TLS/HTTP/2 termination belongs at the reverse proxy.
Keep Rust and PostgreSQL listeners private. Nginx should retain request/response
buffering for ordinary APIs and disable response buffering for WebSockets. Set
client header/body and response-send timeouts at the proxy too: it may receive a
slow client's body before Rust sees it. Proxy body/send timeouts are inactivity
timeouts, while Rust's header/body budgets are absolute. The sample API upstream
read timeout is 130 seconds; increase it if raising the backend request deadline.
Add per-IP and aggregate API connection limits in addition to arrival-rate limits.
Keep separate WebSocket budgets. Increasing Rust admission above database capacity
can increase waiting and memory without improving throughput; use admission,
ordering and database acquisition metrics to tune it.
