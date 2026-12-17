# ChatFS architecture

`chatfsd mount` starts the authenticated client, local sockets, and FUSE
session. `chatfsd invoke` handles mounted launchers. It finds the mount and
uses its private control socket. The daemon resolves the conversation and
message, checks the action against the mounted account's grants, and calls
the server.

| Module | Responsibility |
| --- | --- |
| `src/api/auth.rs` | Select explicit issuer or worker credentials, query issuer capabilities, rotate worker credentials before expiry, revoke on clean unmount, and maintain live session headers. |
| `src/api/client.rs`, `types.rs` | Shared HTTP and WebSocket transport, response types, and bot-only provisioning and native command calls. The same session headers apply to HTTP and the WebSocket upgrade. |
| `src/backend/` | FUSE session lifecycle, WebSocket events and reconnects, and local command and event sockets. |
| `src/fs/` | Inodes, paths, access modes, conversation and attachment caches, and file operations. |
| `src/config.rs`, `src/cli.rs` | Mount configuration and command-line entry points. |

User mounts authenticate with CommonRoom's browser session cookie.
`api/session.rs` checks, renews and revokes sessions and stores them in
a private file. `api/browser.rs` binds the browser projection to its
stable account ID and maps mounted conversation IDs to browser views.
User actions wait for a correlated acknowledgement on the browser
WebSocket. A disconnect drops in-flight actions with uncertain outcomes
and the next connection loads a fresh snapshot. Bot mounts use the
worker projection and keyed HTTP mutations for eligible retries.

## Mounted tree

```text
/
├── README.md
├── chatctl*
├── events.sock -> <runtime>/events.sock
├── accounts/
│   ├── online
│   └── <account>/{profile,presence}
├── direct/<peer>/                    existing direct conversation
├── settings/
│   ├── color/{options,value}
│   └── display-name/{options,value}
├── server/
│   ├── media
│   ├── status
│   └── commands/<command>*
└── <room>/
    ├── info
    ├── members
    ├── recent
    ├── mentions
    ├── read*
    ├── send*
    ├── reply*
    ├── upload*
    ├── commands/<command>*
    ├── settings/                     member rooms only
    │   ├── color/{options,value}
    │   └── display-name/{options,value}
    ├── attachments/<filename>
    └── messages/<author>/
        ├── .author-id -> accounts/<account>
        └── <message-id>/
            ├── body
            ├── info
            ├── reactions
            ├── attachments/<filename>
            ├── reply*
            ├── react*
            ├── edit*
            └── delete*
```

Direct conversations expose the conversation files, history, attachments,
and applicable actions, including a scoped `commands` directory.
`*` marks a launcher script. Transcript references use the mounted
`<author>/<message-id>` path. Message IDs are stable server IDs and history
paging uses sequences. Message attachment entries link to conversation
attachments when available and can otherwise serve the authorized download.
The conversation `upload` launcher requires upload grants and the bot worker's
`media_upload` operation. `server/media` reports media upload limits, account
usage/quota and cleanup state from the account library.

The catalogue under `server/commands` uses global grants. Each conversation
catalogue uses its stable conversation ID. The launcher path selects the
scope, which can be overridden with `--in`. Each directory shares a catalogue
refresh across concurrent lookups. A fresh snapshot invalidates the directory
cache, which also expires after the metadata TTL. If a refresh temporarily
fails, the directory serves its last listing and retries after one second.
User help reads the catalogue from the authorized snapshot, and user commands
execute in the selected WebSocket scope. Bot help and execution use the bot API.

| Entry | Mode and behavior |
| --- | --- |
| Directories | `0555`. Ordinary creation, removal, and rename fail. |
| Readable files | `0444`. Text reads use a per-open buffer. Attachments support byte offsets. |
| Message `body` | `0444` for readers and `0644` when the account can edit. Exposes stored text. Authorized writes stage a replacement and commit on flush or `fsync`. |
| Launchers | `0555`. The server and daemon recheck mutations when invoked. The tree exposes conversation and message actions according to their projected grants. |
| Settings | `options` is `0444`. An authorized `value` is `0644`. Values are buffered and submitted at filesystem flush. Invalid values fail without replacing the server value. |
| Symlinks | `0777`. Access to the target is subject to its own permissions. |
| Runtime sockets | `0600` in a `0700` directory under `XDG_RUNTIME_DIR` or the system temporary directory. `control.sock` handles launcher invocations and `events.sock` streams notifications and accepts bidirectional JSON bot commands (`publish_commands`, `activity`, chat mutations, `message_context`, and `status`). |

The default FUSE access policy on Linux admits the mount owner. `allow_root`
and `allow_other` broaden access. On macOS, `fuser` filters FSKit requests from
users other than the owner and root by default. Keep an owner-only mount under
a private parent directory to protect filesystem data that FSKit caches. The
daemon's private sockets require access as the local mount owner. The `ro`
option preserves action discovery and rejects writes and mutating actions with
a read-only error.

The daemon keeps the room index from authenticated snapshots and loads
history and attachments on demand. WebSocket frames update the projection
and notify event clients. `server/status` exposes the connection state and
checkpoint. `chatctl status` also reports pending operations. Conversation
file handles recheck the active account view on reads. Pending send and command
records and attachment caches live outside the mount. See
[README.md](README.md#daemon-state) for their locations.
