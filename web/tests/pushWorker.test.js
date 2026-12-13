import assert from "node:assert/strict";
import test from "node:test";

test("the worker displays a push and opens the scoped chat with no clients", async (t) => {
  const listeners = new Map();
  const scope = "https://chat.test/commonroom/";
  const shown = [];
  const opened = [];
  const install = (name, value) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
  install("caches", {});
  install("self", {
    registration: {
      scope,
      showNotification: async (title, options) =>
        shown.push({ title, options }),
    },
    clients: {
      matchAll: async () => [],
      openWindow: async (url) => opened.push(url),
    },
    addEventListener: (name, listener) => listeners.set(name, listener),
  });
  await import("../src/mediaWorker.ts");
  const view = "@direct:bob";
  const run = async (name, fields) => {
    const pending = [];
    listeners.get(name)({ ...fields, waitUntil: (work) => pending.push(work) });
    await Promise.all(pending);
  };
  await run("push", {
    data: { json: () => ({ id: "m-1", view, title: "Bob", body: "Hello" }) },
  });
  assert.deepEqual(shown, [
    {
      title: "Bob",
      options: {
        body: "Hello",
        tag: "commonroom-push:m-1",
        data: { id: "m-1", view },
      },
    },
  ]);
  install(
    "Notification",
    class {
      get image() {
        return "";
      }
    },
  );
  await run("push", {
    data: {
      json: () => ({
        id: "m-1",
        view,
        title: "Bob",
        body: "Hello",
        sync_session: "a".repeat(64),
        media_id: "../bad",
      }),
    },
  });
  assert.deepEqual(
    shown[1],
    shown[0],
    "invalid image preserves text and click data",
  );
  let closed = false;
  await run("notificationclick", {
    notification: {
      ...shown[0].options,
      close: () => {
        closed = true;
      },
    },
  });
  assert.equal(closed, true);
  assert.deepEqual(opened, [`${scope}#room=%40direct%3Abob`]);
});
