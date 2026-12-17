# Release 0.5.0

CommonRoom now mounts as a filesystem with ChatFS. The web app keeps drafts
per conversation, previews PDFs and resumes interrupted media downloads.
**Before upgrading, update service definitions for `chatd` and migrate bot
workers to Bot API v2.**

## Chat and media

- Switch conversations without losing a draft. Drag files into chat, open
  contact details from a message author and choose from more reactions.
- Scroll through PDFs in the media viewer, see compact image previews in
  quoted replies and resume media downloads across browser sessions.
- Preview images in push notifications and mute notifications for one hour.
  Plain-text messages keep their literal formatting in notifications.

## ChatFS and bots

- Build [ChatFS](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.0/chatfs/README.md)
  separately to mount a user or bot account on Linux or macOS. Read chat
  history, send messages, upload files and check media usage from the shell.
- Bot mounts can publish mention commands, report activity and receive stop
  requests over `events.sock`. Issuer-backed mounts rotate worker credentials
  before expiry and try to revoke them on clean unmount.
- Bot supervisors can inspect available operations and credential slots,
  replace a worker atomically or revoke individual workers.

## Server and dependencies

- Use `chatd check` to verify stored data offline, `chatd migrate` to check
  the schema and `chatd transfer` to copy SQLite data to PostgreSQL.
- Updated SQLx, Web Push, Serde, Tokio and rustls, along with markdown-it,
  ws and the web development tools.

## Upgrading from 0.4.4

1. Stop the server and bot workers. Back up the entire data directory and
   retain the previous binary and UI for rollback.
2. **The server executable changed from `chat` to `chatd`.** Update service
   units, scripts and download paths. Linux archives are now named
   `chatd-linux-amd64.tar.xz` and `chatd-linux-arm64.tar.xz`.
3. **SQLite stays at v22.** No migration is needed for 0.4.4 databases.
   Run `./chatd check --data-dir /path/to/data` while the server is stopped.
   If your database is still on v21, upgrade it with 0.4.4 first.
4. **Bot API v1 has been removed.** Update workers to use the
   [v2 routes and payloads](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.0/docs/bots.md).
   Send `Bot-Api-Version: 2` on HTTP requests and the `/ws?delta=1` upgrade.
   Preserve that header, `Authorization` and `Idempotency-Key` through proxies.
   Omit `expires_in` from command responses and send `commands_changed` when
   the catalogue changes.
5. Deploy the matching `ui.tar.xz` alongside the server. Keep previous hashed
   assets available for open tabs, restart services and run the
   [post-deploy checks](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.0/docs/deployment.md#post-deploy-checks).
