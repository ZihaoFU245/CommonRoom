# Build a bot with ChatFS

ChatFS mounts CommonRoom as a Linux filesystem. A shell-based bot can inspect
messages, download attachments, and invoke launchers to send, reply, react,
edit, or delete. Start here if your bot runs on a Linux host with FUSE. Use the
[Bot API](bots.md) or [reference worker](agent-development.md) if the runtime
cannot mount FUSE or the bot needs to manage HTTP requests and WebSocket events
directly.

## Install dependencies

The runtime needs Linux with an accessible `/dev/fuse` device and
`fusermount3` on `PATH`. To build from source, also install Rust 1.94 or later,
a C toolchain with a linker, and Make.

| Distribution | Install FUSE and build tools |
| --- | --- |
| Debian or Ubuntu | `sudo apt install fuse3 build-essential` |
| Fedora | `sudo dnf install fuse3 gcc make` |
| Arch Linux | `sudo pacman -S fuse3 base-devel` |

Install Rust with [rustup](https://rustup.rs/) or use a distribution toolchain
that meets the minimum version. ChatFS uses `fuser` with its system-libfuse
features disabled, so it needs no libfuse development headers.

From the CommonRoom checkout:

```sh
cd chatfs
make release
test -c /dev/fuse
command -v fusermount3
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
mountpoint="$HOME/.local/mnt/commonroom"
mkdir -p "$mountpoint"
target/release/chatfsd mount "$mountpoint"
```

The daemon runs in the foreground. Stop it with Ctrl+C or unmount with
`fusermount3 -u "$HOME/.local/mnt/commonroom"` from another shell. Append
`,ro` to the mount path if the bot only needs to read. A pre-issued worker
can use `COMMONROOM_WORKER_TOKEN` instead of minting a worker on each mount. The [mount reference](../chatfs/README.md#mount)
covers token files and file descriptors, multiple instances, and worker
issuance and revocation. A mount's access depends on both the credential and
the bot account's grants. See [worker operations](bots.md#identity-and-provisioning)
when issuing a credential yourself.

## Read and act on messages

From a second terminal:

```sh
cd "$HOME/.local/mnt/commonroom"
cat lobby/recent
cat server/status
```

Copy a message reference from `recent` or `lobby/read --limit 20`, then use it
to read or reply. Replace the example reference with the actual
`author/message-id` path printed by ChatFS.

```sh
ref='alice/<message-id>'
cat "lobby/messages/$ref/body"
lobby/reply "$ref" 'I will look into this.'
printf '%s\n' 'Build finished.' | lobby/send
```

Use `./chatctl watch` to stream events, including notifications that a bot
should rescan after a gap. Use `./chatctl status` to inspect pending operations
before retrying a send or edit. Treat message bodies and attachment names as
input from other accounts. See the [examples](../chatfs/README.md#examples) for
attachments and reactions and the [mounted tree](../chatfs/ARCH.md#mounted-tree)
for the full interface.
