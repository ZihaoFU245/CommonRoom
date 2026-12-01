import assert from "node:assert/strict";
import test from "node:test";
import {
  connectPreferences,
  disconnectPreferences,
  changePreference,
  flushPreferences,
  preferenceValue,
  preferenceError,
  receivePreferences,
  subscribePreferences,
  queueAccountPreferenceSave,
  optimisticPreferences,
  currentPreferences,
} from "../src/features/preferences/account.ts";
import { legacyChatPins } from "../src/features/preferences/chatPins.ts";

function fixture(t) {
  const saved = new Map();
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    },
  });
  t.after(() => {
    disconnectPreferences();
    if (descriptor)
      Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
  return saved;
}
function cloud() {
  let values = {};
  let revision = 0;
  return async (patch, initialize) => {
    for (const [key, value] of Object.entries(patch)) {
      if (!initialize || values[key] === undefined) {
        if (value === null) delete values[key];
        else values[key] = value;
      }
    }
    revision++;
    return { values: { ...values }, sync: { instance: "server", revision } };
  };
}

test("legacy pins migrate in order using stable IDs and never restore a remote unpin", async (t) => {
  const local = fixture(t);
  // Server URL access is memoized by the application's server selector.
  const { serverBaseUrl } = await import("../src/api/server.ts");
  const previous = globalThis.document;
  globalThis.document = { baseURI: "https://chat.example/" };
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  const base = serverBaseUrl();
  const snapshot = {
    account_access: { id: "alice" },
    rooms: [{ name: "renamed", id: "room-id" }],
    private_access: { "@bob": { id: "private-id" } },
  };
  local.set(
    `commonroom-chat-list:${JSON.stringify([base, "alice"])}`,
    JSON.stringify({
      pinned: ["@bob", "id:room-id", "gone", "renamed", 4],
      unread: ["renamed"],
    }),
  );
  const imported = legacyChatPins(snapshot);
  assert.deepEqual(imported, {
    "pinned.private-id": "0",
    "pinned.room-id": "1",
  });
  const transport = cloud();
  await transport({ "pinned.room-id": "false" }, false);
  await connectPreferences("alice", transport, undefined, false, imported);
  assert.equal(preferenceValue("pinned.room-id", ""), "false");
  assert.equal(preferenceValue("pinned.private-id", ""), "0");
  changePreference("pinned.private-id", "false");
  assert.equal(currentPreferences()["pinned.private-id"], "false");
  await flushPreferences();
  disconnectPreferences();
  local.clear();
  await connectPreferences("alice", transport);
  assert.equal(preferenceValue("pinned.private-id", ""), "false");
});

test("listener failures after acknowledgement do not retry committed preferences", async (t) => {
  fixture(t);
  const transport = cloud();
  let writes = 0;
  await connectPreferences("alice", async (patch, initialize) => {
    if (!initialize) writes++;
    return transport(patch, initialize);
  });
  changePreference("theme", "dark");
  const failure = new Error("Broken subscriber");
  const unsubscribe = subscribePreferences(() => {
    throw failure;
  });
  t.after(unsubscribe);
  await assert.rejects(flushPreferences(), (error) => error === failure);
  unsubscribe();
  await flushPreferences();
  assert.equal(writes, 1);
  assert.equal(preferenceValue("theme", ""), "dark");
  assert.equal(preferenceError(), "");
});

test("first device seeds local settings; subsequent login pulls cloud values and fills only unset fields", async (t) => {
  const local = fixture(t);
  const transport = cloud();
  local.set("commonroom-theme", "dark");
  local.set("commonroom-name-colors", "on");
  local.set("commonroom-fonts", '{"chat":22,"ui":17}');
  local.set("commonroom-notifications", "on");
  await connectPreferences("alice", transport);
  assert.equal(preferenceValue("theme", ""), "dark");
  assert.equal(preferenceValue("message_preview_height", ""), "256");
  changePreference("message_preview_height", "1024");
  await flushPreferences();
  assert.equal(preferenceValue("name_colors", ""), "true");
  assert.equal(preferenceValue("font.chat", ""), "22");
  // Notification preference imports even on a device with no Notification API.
  assert.equal(preferenceValue("notifications", ""), "true");
  disconnectPreferences();
  local.clear();
  local.set("commonroom-theme", "light");
  await connectPreferences("alice", transport);
  assert.equal(preferenceValue("theme", ""), "dark");
  assert.equal(preferenceValue("font.chat", ""), "22");
  assert.equal(preferenceValue("message_preview_height", ""), "1024");
  disconnectPreferences();
  await transport({ theme: null }, false);
  local.clear();
  local.set("commonroom-theme", "custom");
  await connectPreferences("alice", transport);
  assert.equal(preferenceValue("theme", ""), "custom");
  assert.equal(preferenceValue("font.chat", ""), "22");
});

test("patches retain concurrent device updates, pending edits and reject stale responses", async (t) => {
  fixture(t);
  const transport = cloud();
  let finish;
  await connectPreferences("alice", async (patch, initialize) => {
    if (initialize) return transport(patch, true);
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  changePreference("theme", "dark");
  const flushing = flushPreferences();
  const newer = await transport({ theme: "light", latex: "true" }, false);
  receivePreferences(newer);
  assert.equal(
    preferenceValue("theme", ""),
    "dark",
    "keep optimistic edit until acknowledged",
  );
  assert.equal(preferenceValue("latex", ""), "true");
  finish({
    values: { theme: "dark" },
    sync: { instance: "server", revision: 1 },
  });
  await flushing;
  assert.equal(
    preferenceValue("theme", ""),
    "light",
    "newer authoritative change survives older write response",
  );
  assert.equal(preferenceValue("latex", ""), "true");
});

test("failed writes remain pending for retry; logout isolates in-flight completion and cached accounts", async (t) => {
  const local = fixture(t);
  const transport = cloud();
  let fail = true;
  await connectPreferences("alice", async (patch, initialize) => {
    if (!initialize && fail) throw Error("offline");
    return transport(patch, initialize);
  });
  changePreference("theme", "dark");
  await flushPreferences();
  assert.match(preferenceError(), /could not sync/u);
  assert.equal(preferenceValue("theme", ""), "dark");
  fail = false;
  await flushPreferences();
  assert.equal(preferenceError(), "");
  assert.equal(
    JSON.parse(local.get("commonroom-preferences:alice")).theme,
    "dark",
  );
  disconnectPreferences();
  await connectPreferences("bob", cloud());
  assert.equal(preferenceValue("theme", ""), "system");
});

test("queued writes from a prior account never start after switching accounts", async (t) => {
  fixture(t);
  const transport = cloud();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writes = [];
  await connectPreferences("alice", async (patch, initialize) => {
    if (!initialize) {
      writes.push(patch);
      started.resolve();
      await release.promise;
    }
    return transport(patch, initialize);
  });
  const first = queueAccountPreferenceSave({ theme: "dark" }, transport);
  const second = queueAccountPreferenceSave({ latex: "false" }, transport);

  await started.promise;
  await connectPreferences("bob", cloud());
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(writes, [{ theme: "dark" }]);
  assert.equal(preferenceValue("theme", ""), "system");
});

test("unsent preference patches coalesce and stay visible during an in-flight write", async (t) => {
  fixture(t);
  const transport = cloud();
  const release = Promise.withResolvers();
  const writes = [];
  await connectPreferences("alice", async (patch, initialize) => {
    if (!initialize) {
      writes.push(patch);
      await release.promise;
    }
    return transport(patch, initialize);
  });
  const key = "notification_default_replies.room1";
  const saves = [
    queueAccountPreferenceSave({ [key]: "false" }, transport),
    queueAccountPreferenceSave({ [key]: "true" }, transport),
    queueAccountPreferenceSave({ [key]: null }, transport),
    queueAccountPreferenceSave(
      { notification_default_replies: "false" },
      transport,
    ),
  ];
  assert.deepEqual(writes, [{ [key]: "false" }]);
  assert.equal(optimisticPreferences({})[key], undefined);
  assert.equal(optimisticPreferences({}).notification_default_replies, "false");
  release.resolve();
  await Promise.all(saves);
  assert.deepEqual(writes, [
    { [key]: "false" },
    { [key]: null, notification_default_replies: "false" },
  ]);
  assert.equal(preferenceValue(key, "inherited"), "inherited");
});

test("blocked local storage still seeds defaults and receives server updates", async (t) => {
  fixture(t);
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("blocked", "SecurityError");
    },
  });
  await connectPreferences("alice", cloud());
  assert.equal(preferenceValue("theme", ""), "system");
  changePreference("name_colors", "true");
  await flushPreferences();
  assert.equal(preferenceValue("name_colors", ""), "true");
});
