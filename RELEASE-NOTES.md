# CommonRoom 0.4.0

## Chat and navigation

- Rooms and private chats now share one list, with unread conversations below
  pinned chats. Pins sync across devices and survive renames. Existing local
  pins import on sign-in, and mobile swipes let you mark chats read or unread.
- Group Info, Contact Info, and Profile & Settings open in a side panel on wide
  screens and as pages on mobile. Group Info brings member management, room
  avatars, notification settings, and permission-aware chat cleanup together.
- Browse shared media and documents, preview or download attachments, and jump
  back to the message that shared them.
- Select a passage to reply to it, and collect several excerpt replies into one
  message. Clicking an excerpt jumps to the original passage and highlights it.
- Run commands from the chat composer and see results in the conversation.
  The dedicated Command view has been removed. The web app also loads less
  JavaScript at startup and has improved Safari keyboard and touch behavior.

## Notifications and the web app

- Opt in to Web Push under **Settings → Notifications** on supported browsers.
  Configure defaults and filters globally or per conversation, including
  controls for bot messages and bot mentions. On iPhone and iPad, open the app
  from its Home Screen icon to enable push. [Web Push setup][push]
- After an online visit, the installed web app can reopen recently saved chats,
  previously loaded history, and cached attachments offline. Failed sends keep
  their drafts, and chat reconnects when the network returns. The connection
  dot is red offline, amber while connecting or reconnecting, and green when
  chat is ready. [Offline behavior][offline]
- Settings shows an accent dot when a newer web build is deployed on your
  instance. Open the update row to reload the app or dismiss the indicator.

## Upgrade from 0.3.2

Existing SQLite v21 databases can be reused directly. Stop 0.3.2, back up the
database and object store, and deploy the 0.4.0 server and `ui.tar.xz` together.
Keep the previous hashed web assets during the rollout and revalidate the HTML
and service worker in Nginx. [Upgrade instructions][upgrade]

Web Push is opt-in. To enable it on a self-hosted server, configure
`CHAT_VAPID_PRIVATE_KEY` and `CHAT_VAPID_SUBJECT`. [Web Push setup][push]

The SimpleBot reference worker has been removed from the repository. Existing
SimpleBot installations can continue as independently managed workers through
Bot API v1. Keep their credentials, state, and workspace with the worker.
[Worker compatibility][workers]

[push]: https://github.com/ZihaoFU245/CommonRoom/blob/release-0.4.0/docs/deployment.md#web-push
[offline]: https://github.com/ZihaoFU245/CommonRoom/blob/release-0.4.0/docs/deployment.md#offline-web-app
[upgrade]: https://github.com/ZihaoFU245/CommonRoom/blob/release-0.4.0/docs/deployment.md#upgrades-and-backups
[workers]: https://github.com/ZihaoFU245/CommonRoom/blob/release-0.4.0/docs/data.md#external-worker-state
