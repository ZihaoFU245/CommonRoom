# Release 0.5.1

CommonRoom now supports FHS-style Linux server deployments with separated
configuration and database directories, offline SQLite backups via
`chatd export`, and an editable `SERVER.txt` default server URL in the web UI
build artifact.

## Server and Linux deployment

- Separate configuration from runtime database state with `--config FILE`
  (`CHAT_CONFIG`), keeping `./data` as the self-contained development default.
- Added [deploy/chatd.service](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.1/deploy/chatd.service)
  and updated [deployment documentation](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.1/docs/deployment.md)
  for `/etc/chat/config.json`, `/etc/chat/chatd.env`, and `/var/lib/chatd`.
  Rewritten `config.json` files stay pretty-printed JSON with a trailing
  newline.
- Added `chatd export [--data-dir DIR] [--config FILE] [DIRECTORY]` to verify
  an offline SQLite database under the folder lock and write `config.json` plus
  a compacted single-file `chat.sqlite` (`VACUUM INTO`) into a self-contained
  `data/`-format backup directory.
- Registered the Unix `SIGTERM` shutdown handler before logging server
  readiness so immediate `systemctl stop` requests always shut down gracefully
  and checkpoint SQLite.

## Web client

- Included an empty editable `dist/SERVER.txt` in `ui.tar.xz`. When empty, the
  web app defaults to its own origin and base path; when populated with a
  server URL, fresh browsers with no cache or prior login default to that
  server without rebuilding the UI.
- Warm cached starts open immediately from local storage with zero network
  wait. Prior logins keep their previously used server across `SERVER.txt`
  changes, and manual overrides from the login gear button always take
  precedence.

## Upgrading from 0.5.0

1. Stop `chatd`. Back up your existing data directory (or run
   `chatd export /path/to/backup` with the new binary) and keep the previous
   binary and UI for rollback.
2. **SQLite stays at v22 and PostgreSQL stays at v1.** No schema migration is
   required.
3. Optional: to move an existing `data/` deployment into the Linux FHS layout,
   move `data/config.json` to `/etc/chat/config.json`, place environment
   variables in `/etc/chat/chatd.env` (`0600 root:root`), move the remaining
   files (`chat.sqlite` and any `-wal`/`-shm` files) into `/var/lib/chatd/`,
   and run `chatd` with `--config /etc/chat/config.json --data-dir /var/lib/chatd`.
4. Deploy the matching `ui.tar.xz` alongside the server, restart services, and
   run the
   [post-deploy checks](https://github.com/ZihaoFU245/CommonRoom/blob/release-0.5.1/docs/deployment.md#post-deploy-checks).
