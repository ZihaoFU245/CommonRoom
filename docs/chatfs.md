# Build a bot with ChatFS

ChatFS mounts CommonRoom as a filesystem on Linux and macOS. A shell-based bot
can inspect messages, download attachments, and invoke launchers to send,
reply, react, edit, or delete. Use the [Bot API](bots.md) or
[reference worker](agent-development.md) if the runtime cannot mount FUSE or
the bot needs to manage HTTP requests and WebSocket events directly.

## Install dependencies

To build from source, install Rust 1.94 or later, a C toolchain with a linker,
and Make. On Linux, ChatFS needs an accessible `/dev/fuse` device and
`fusermount3` on `PATH`.

| Distribution | Install FUSE and build tools |
| --- | --- |
| Debian or Ubuntu | `sudo apt install fuse3 build-essential` |
| Fedora | `sudo dnf install fuse3 gcc make` |
| Arch Linux | `sudo pacman -S fuse3 base-devel` |

On macOS 27 or later, install [macFUSE](https://macfuse.github.io/) 5.5 or
later and enable its FSKit file system extension in System Settings → General
→ Login Items & Extensions → File System Extensions. Install the Xcode
Command Line Tools to build. Linux builds use `fuser`'s native Rust mount
implementation and need no system libfuse development headers.

Install Rust with [rustup](https://rustup.rs/) or use a distribution toolchain
that meets the minimum version.

From the CommonRoom checkout:

```sh
cd chatfs
make release
```

The binary is `chatfs/target/release/chatfsd` relative to the repository root.
See the [ChatFS README](../chatfs/README.md) for debug builds and development
checks.

## Provision and mount

In the server console, register a bot for an existing room and issue a
credential:

```text
/bot new helper #lobby
/bot token new helper chatfs-issuer
```

In Bash, enter the issuer token at the hidden prompt. Set the server URL to
your deployment, including its path prefix.

```bash
read -rsp 'ChatFS issuer token: ' COMMONROOM_ISSUER_TOKEN
printf '\n'
export COMMONROOM_ISSUER_TOKEN
export COMMONROOM_SERVER=https://chat.example/chat/
mount_root="$HOME/.chatfs-mounts"
mkdir -p -m 700 "$mount_root"
mountpoint="$mount_root/commonroom"
target/release/chatfsd mount "$mountpoint"
```

The daemon runs in the foreground. Stop it with Ctrl+C or unmount from another
shell using `fusermount3 -u "$mountpoint"` on Linux or `umount "$mountpoint"`
on macOS, with `mountpoint` set to the mounted path. Append
`,ro` to the mount path if the bot only needs to read. A pre-issued worker
can use `COMMONROOM_WORKER_TOKEN` instead of minting a worker on each mount. The [mount reference](../chatfs/README.md)
covers token files and file descriptors, multiple instances, and worker
issuance and revocation. A mount's access depends on both the credential and
the bot account's grants. See [worker operations](bots.md#identity-and-provisioning)
when issuing a credential yourself.

## Read and act on messages

From a second terminal:

```sh
cd "$HOME/.chatfs-mounts/commonroom"
cat lobby/recent
cat server/status
cat server/media  # requires a worker with library access
```

Copy a message reference from `recent` or `lobby/read --limit 20`, then use it
to read or reply. Replace the example reference with the actual
`author/message-id` path printed by ChatFS.

```sh
ref='alice/<message-id>'
cat "lobby/messages/$ref/body"
lobby/send 'Build finished.'
lobby/reply "$ref" 'I will look into this.'
printf '%s\n' 'Build finished.' | lobby/send
```

For `server/media`, append `,library` to the mountpoint when using an issuer.
This grants the worker account-wide library management, including writes.
Standalone uploads consume quota immediately and may be cleaned up if left
unreferenced.

`server/media` reports upload availability, the per-file size limit, account
usage/quota, cleanup state, and whether uploads are paused. Message sends and
replies use Markdown by default; pass `--plain-text` to disable it. Repeat
`--attach` for multiple files, or run `upload` in a conversation and include
the Markdown references it prints in a later message. The server's retraction
operation is mounted as `delete` in a message directory.

Use `./chatctl watch` to stream events, including notifications that a bot
should rescan after a gap. Use `./chatctl status` to inspect pending operations
before retrying a send or edit. Treat message bodies and attachment names as
input from other accounts. See the [examples](../chatfs/README.md#examples) for
attachments and reactions and the [mounted tree](../chatfs/ARCH.md#mounted-tree)
for the full interface.
