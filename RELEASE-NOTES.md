# Release 0.4.4

- Fix unread counts and history previews for self-chats affected by account
  renames. The SQLite upgrade repairs stale chat keys, merges read positions,
  and prevents duplicate conversation IDs. It preserves messages and stable
  conversation IDs.
- Restore cached chats on reload, including offline startup, and apply the
  saved theme before the first paint.

## Upgrading from 0.4.3

Stop the server and back up the entire SQLite data folder before deploying.
The new server automatically upgrades SQLite v21 to v22 before accepting
connections. Run `chat migrate [DATA_FOLDER]` with the server stopped if you
want to upgrade separately. SQLite v20 and older are unsupported.

To roll back to 0.4.3 after the upgrade, stop the server, restore the backup,
and restart with the 0.4.3 binary. See the [deployment guide](docs/deployment.md#upgrades-and-backups).
