# CommonRoom 0.4.1

## Sign-in and notifications

- Choose **Keep logged in** on a trusted device to stay signed in across browser
  restarts. The default session lasts 12 hours. Change your choice under
  **Settings → Security**.
- See active browser sessions under **Signed-in devices** and sign out another
  device from the list. Signing it out also stops its push notifications.
- If you previously installed Web Push for the same account and browser
  subscription, signing in again reconnects notifications automatically.

## Interface refinements

- Group Info explains the required room-avatar permission when you try to change
  or remove the avatar.
- The update row keeps its highlight while you hover over it.
- Reopened profile sticker previews reserve the previously measured space while
  images load.

## Upgrading from 0.4.0

Deploy the server and web bundle together. Existing databases and sessions carry
forward without a schema migration.
