# ChatFS

ChatFS exposes CommonRoom as a filesystem on Linux and macOS for agents and shell users.
Sign in with a CommonRoom user account or mount with bot credentials. The
daemon holds the session and caches. Mounted commands forward requests over
a private Unix socket.

## Requirements

- Linux with `/dev/fuse` and `fusermount3`.
- macOS 27 or later with [macFUSE](https://macfuse.github.io/) 5.5 or later.
  Enable the macFUSE file system extension in System Settings → General →
  Login Items & Extensions → File System Extensions.
  If macFUSE is missing from the list, see the
  [LaunchServices registration fix](https://github.com/macfuse/macfuse/wiki/Troubleshooting#fskit-file-system-extensions-become-unavailable-after-repeated-mounts).
- Rust 1.94 or newer to build.
- A CommonRoom user account, bot issuer token, or bot worker token.
  A worker needs `read` and the operations it will use. Workers expire within 24 hours.

## Build

On macOS, install the Xcode Command Line Tools to build.

```sh
cd chatfs
make build          # target/debug/chatfsd
make check          # fmt, clippy, unit tests
```

Linux uses the released `fuser` 0.19 with its native Rust mount implementation.
The macOS build pins an upstream `fuser` revision that loads macFUSE's FSKit
framework at runtime. Both use the same Cargo lockfile.

## Mount a user account

```sh
export COMMONROOM_SERVER=https://chat.example/chat/
mkdir -p -m 700 "$HOME/.chatfs-mounts/commonroom"
chatfsd login --keep-logged-in
chatfsd login status
chatfsd mount "$HOME/.chatfs-mounts/commonroom"
```

Login prompts in the terminal for any missing username or password. Set
`COMMONROOM_USERNAME` and one of `COMMONROOM_PASSWORD` or
`COMMONROOM_PASSWORD_FILE` for unattended login, and pass `--non-interactive`
to disable prompts. A password file contains the password with an optional
final newline. Login checks the saved session before opening the password file
or reading the password environment variable.

ChatFS stores the server-issued session in a private file under
`$XDG_STATE_HOME/chatfs/credentials/`, falling back to
`~/.local/state/chatfs/credentials/`. The default file is scoped to the
server URL, including its deployment path. Pass `--credentials-file PATH`
or set `COMMONROOM_CREDENTIALS_FILE` to choose a file. Use distinct files
to keep multiple accounts signed in on the same deployment. Pass the same
server and file to `login`, `login status`, `mount`, and `logout`.

`chatfsd login status` reports the account ID and keep-logged-in setting
from CommonRoom. It exits with 0 for a valid session, 1 when sign-in is
required, and 2 when the check fails. `--keep-logged-in` enables
CommonRoom's remembered sessions. A running mount records activity and saves
the renewed expiry. `chatfsd logout` revokes the session and removes the
local file after CommonRoom confirms revocation.

Each mount is bound to the account that opened it. `chatctl status` reports
the account and live connection state. A temporary outage puts the
mount into `reconnecting`. After reconnect, ChatFS reloads the authorized
view and invalidates open file handles so reopening a file reads the new
view. Expiry or revocation ends access and the daemon unmounts with an
authentication error.

### Run under systemd

The [example unit](chatfs.service) assumes a regular user named `chatfs`,
an owned mountpoint at `/mnt/chat`, and the binary installed at
`/usr/local/bin/chatfsd`. Give the service user access to FUSE and create
the mountpoint before starting the unit. Place the CommonRoom password in
the root-owned `/etc/chatfs/password` with mode `0600`. Set the deployment
URL and CommonRoom username in the unit, install it as
`/etc/systemd/system/chatfs.service`, then run
`sudo systemctl daemon-reload` and `sudo systemctl enable --now chatfs`.

systemd provides the password through `LoadCredential=` and stores the
session in the private `StateDirectory=`. `ExecStartPre` reuses a valid
session or signs in before starting the foreground mount.

## Mount a bot

For local development, run `./auto/build.sh debug` from the repository root,
then start `./auto/debug.sh`.
It serves the API and WebSocket on `http://127.0.0.1:3000`, the ChatFS default.
In the server console, `/bot new helper #lobby` registers a bot for an
existing room, and `/bot token new helper chatfs-issuer` prints an issuer token.

From `chatfs/`, set `COMMONROOM_ISSUER_TOKEN` to that token and run:

```sh
mount_root="$HOME/.chatfs-mounts"
mkdir -p -m 700 "$mount_root"
mountpoint="$mount_root/commonroom"
target/debug/chatfsd mount "$mountpoint"
```

For a pre-issued worker, set `COMMONROOM_WORKER_TOKEN` instead. Use
`--issuer-token-file PATH` or `--worker-token-file PATH` for a credential
file, or `--issuer-token-fd N` or `--worker-token-fd N` for an inherited
descriptor. The explicit `--issuer-token TOKEN` and `--worker-token TOKEN`
flags are also available. Prefer the environment, file, or descriptor to
keep the secret out of the command line. Supply one credential flag at most.
A flag overrides the environment. Without a flag, set only one of the two
token variables.

Issuer mode creates an account-wide worker for up to 23 hours on each mount
attempt that reaches issuance. The server counts issuers and workers toward
the same limit of eight credentials per bot. A daemon stop leaves its worker
valid until expiry or revocation.

If the server reports `Credential limit or duplicate label`, list the bot's
credentials in the server console and revoke an unused worker. Use the ID of
a worker you recognize, such as an old `chatfs-…` entry:

```text
/bot token ls helper
/bot token rm helper WORKER_ID
```

Retry the mount after freeing a slot. For frequent restarts, reuse a
pre-issued worker through `COMMONROOM_WORKER_TOKEN` or `--worker-token-file`
until it expires.

With a server that supports bulk worker revocation, a supervisor that owns
all workers for a bot can clear them at startup using its issuer credential:

```sh
target/debug/chatfsd mount "$mountpoint" --clear-workers
```

This revokes every existing worker for that bot, including workers used by
other sessions, then issues a replacement. Clearing and issuance are separate
requests, so an issuance failure after a successful clear leaves the old
workers revoked. A mount without the flag preserves existing credentials.
See [Bot credentials](../docs/bots.md#identity-and-provisioning).

For a remote deployment, pass `--server https://chat.example/chat/` or set
`COMMONROOM_SERVER`. The path prefix applies to HTTP and WebSocket requests.
The full mount spec is `[SERVER=][INSTANCE:]MOUNTPOINT[,options]`. For example,
`"work:$mountpoint,ro"` selects instance `work` and mounts read-only.
Use a distinct instance for independent mounts on the same host.

The daemon validates the credential and receives an initial WebSocket
snapshot before opening the FUSE session. It stays in the foreground. Stop
it with Ctrl-C or SIGTERM. From another shell, set `mountpoint` to the mounted
path and run `fusermount3 -u "$mountpoint"` on Linux or `umount "$mountpoint"`
on macOS.

On macOS, run ChatFS as the logged-in user. For an owner-only mount, use a
mountpoint under a private parent directory such as one created with
`mkdir -m 700 "$HOME/.chatfs-mounts"`. FSKit can answer cached requests before
the daemon sees them. If a daemon crash leaves a stale FSKit volume, run
`umount` on the mountpoint before restarting ChatFS. The `stale=ok` mount
option automatically detaches disconnected ChatFS mounts on Linux.

See [ARCH.md](ARCH.md) for the mounted tree and permissions.

## Examples

```sh
cd "$HOME/.chatfs-mounts/commonroom"
ls
cat README.md
cat server/status
cat engineering/recent
cat engineering/messages/alice/8421/body
cat engineering/messages/alice/8421/info
cat engineering/messages/alice/8421/reactions

engineering/send < /tmp/message.txt
printf '%s\n' 'build finished' | engineering/send
engineering/reply alice/8421 'looks good'
engineering/reply alice/8421 < /tmp/reply.txt
engineering/reply --help
engineering/messages/alice/8421/reply 'looks good'
engineering/messages/alice/8421/reply < /tmp/reply.txt
engineering/messages/alice/8421/reply --help
engineering/messages/alice/8421/react add 👍
engineering/messages/alice/8421/react remove 👍
engineering/messages/alice/8421/edit 'corrected text'
printf '%s\n' 'corrected text' | engineering/messages/alice/8421/edit
engineering/messages/alice/8421/delete

engineering/read --limit 20
engineering/read --around alice/8421 --limit 10
engineering/read --from alice/8400 --through alice/8421

cat engineering/attachments/build-log.txt
head -n 20 engineering/attachments/build-log.txt
tail -n 30 engineering/attachments/build-log.txt
cmp engineering/attachments/build-log.txt \
    engineering/messages/alice/8421/attachments/build-log.txt
cp engineering/attachments/build.tar.gz /tmp/

printf '%s\n' 'report attached' | engineering/send --attach /tmp/report.txt
server/commands/room ls
server/commands/permissions --in engineering
server/commands/sudo room ls --help
engineering/commands/room ls --help
./chatctl watch --help
(cd engineering && ./commands/permissions && ./commands/whoami)
```

Use the `author/message-id` reference from `recent` or `read` with the room's
`reply` launcher. The launcher inside an individual message directory
already knows the target. For either form, pass one quoted text argument or
pipe or redirect a draft to stdin. Use `--` before text starting with a dash.

User sends and replies print `Sent.` once CommonRoom acknowledges the
action. Bot sends and replies print the absolute path of the new message
directory on confirmation. When the connection drops before acknowledging a
user action, the command exits with an uncertain outcome. Inspect the
conversation before retrying. ChatFS reconnects without replaying the action.
A pending bot operation prints a status message.
Server command launchers under `server/commands` default to global scope,
even when the current directory is inside a conversation. A launcher under
a room's or direct chat's `commands` directory defaults to that conversation.
Use `--in engineering`, `--in direct/alice`, or a conversation ID to select
a conversation explicitly. Use `--in @global` to select global scope.
Each directory lists the commands the server makes available in its scope.
When available, `sudo room ls` and `sudo /room ls` both request server-side
elevation. Run `sudo --help` to see which commands it can wrap.

Mounted commands accept `--help` or `-h`. When calling through `chatfsd invoke`
directly, put command flags after the separator, as in
`chatfsd invoke "$HOME/.chatfs-mounts/commonroom/lobby/read" -- --help`.

### Editing a message

The `body` file exposes the stored message text, including Markdown source.
When your account can edit the message, `body` is writable and the directory
contains `edit`. From that directory:

```sh
./edit 'Corrected text'
./edit < /tmp/replacement.txt
printf '%s\n' 'Corrected text' > body
printf '\nOne more line\n' >> body
sed 's/old/new/g' body | tee body >/dev/null
cp /tmp/replacement.txt body
```

ChatFS submits a complete replacement on close or `fsync`. The server trims
outer whitespace and accepts nonempty UTF-8 text up to 4,000 characters.
Blank or invalid replacements preserve the previous message. If the server
reply is delayed on a bot mount, close or `fsync` can return `EAGAIN`
while the edit is pending. Check `chatctl status` for pending operations.
On a user mount, a lost acknowledgement is reported as an I/O error. Editors that
save by creating and renaming a temporary file inside the mount need a
local draft. Copy the draft into `body` or pass it to `edit`.

For a bot created with the default room grants, a server operator can enable
editing the bot's own messages with both grants:

```text
/grant helper #lobby w:message.edit.own
/grant helper #lobby /edit
```

The mount also needs an account-wide worker with `read` and `commands`.
A read-only mount preserves discovery and rejects edits.

### Settings

Writable settings are files whose mode allows writing. Read `options` first;
`printf 'blue\n' > settings/color/value` replaces the value and `inherit`
clears a room-level override. Write failures are reported by `close(2)`.
Read-only mounts keep writable-looking settings and launchers so mutations
fail with `EROFS` from the filesystem rather than an unrelated `EACCES`.

## Events and status

A worker can connect to `events.sock` and poll the connected file descriptor:

```sh
python3 - <<'PY'
import os
import socket
s = socket.socket(socket.AF_UNIX)
s.connect(os.path.expanduser('~/.chatfs-mounts/commonroom/events.sock'))
print(s.recv(65536).decode(), end='')
PY
```

The stream starts with a `ready` line and then emits one tab-separated record
per line with the event kind and any conversation or event fields. A
`resync` record means the client observed a gap and reconciled its room caches;
`interrupt` records report interrupted replies. Message paths are stable
UUID-based paths; transcript references are for typing convenience.
`chatctl watch` prints the same stream, `chatctl watch --upstream` shows upstream conversation and interrupt summaries, and `chatctl status`
reports pending sends and connected state. Read `server/status` for the
checkpoint.

## Daemon state

Attachment bytes are cached under `$XDG_CACHE_HOME/chatfs/downloads` (or
`~/.cache/chatfs/downloads`), separated by server, account, instance, and
mountpoint. Idle files are evicted toward `cache_size` (default `256MiB`).

Writable bot mounts keep pending send and native command records under
`$XDG_STATE_HOME/chatfs/<instance>/<server>/<account>/pending.json` (or
`~/.local/state/chatfs/…`). Use a distinct instance for a second writable
mount of the same account and server. Records survive unmount and are
retried with the original idempotency key within 23 hours. Older records
are reported as `needs-review`. Legacy journals directly under an instance
have no account identity and are preserved for manual review. Read-only
mounts skip recovery. Reaction changes use a single server request.

The worker checkpoint comes from the server snapshot and is reported in
`server/status`. While the event session is disconnected, conversation
reads require reconnection. Server data and accepted operations persist
after unmounting.

## Development

```sh
make fmt
make clippy
make test
make release
```

Unit tests cover path escaping, CLI parsing, settings validation, invocation
parsing, and directory entries. Mount smoke tests require the platform FUSE
runtime listed above.
