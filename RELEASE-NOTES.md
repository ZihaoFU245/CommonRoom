# Release 0.4.3

1. Open a cached chat while offline. A shared Storage screen shows the space
   used by offline messages and media, and lets you set limits or clear it.
2. Install Web Push for background notifications and opt into background message
   sync. Revoking a device also signs it out of the cached app.
3. Find recent conversations faster with activity sorting and reorder pinned
   chats. Mobile swipe gestures, reply feedback, and image loading are smoother.
4. Browser writes acknowledge durable saves, and the server recovers if it
   cannot publish a saved message. Reload drafts omit password commands.
5. SQLite batches history and unread queries. Smaller WebSocket updates and
   more focused cache invalidation reduce work during active conversations.
6. Bot message and command limits handle Unicode consistently, and bot flags
   survive history reloads and database transfers.

## Upgrading from 0.4.2

Deploy the server and web build together. Background sync and WebSocket delta
formats changed. Back up the SQLite data folder while the server is stopped.
The new server upgrades v21 to v22 at startup and adds a unique conversation-ID
index. Use `chat migrate` to apply the same upgrade without starting the server.
Account preferences carry forward.
