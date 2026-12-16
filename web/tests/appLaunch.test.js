import assert from "node:assert/strict";
import test from "node:test";
import { handleAppLaunches } from "../src/features/preferences/appLaunch.ts";

const base = "https://chat.example/app/";

function fixture(
  route,
  { standalone = true, referrer = "", queue = true } = {},
) {
  const calls = [];
  const location = new URL(route, base);
  let consumer;
  const app = {
    location,
    document: { referrer },
    history: {
      state: null,
      replaceState(_state, _title, path) {
        location.href = new URL(path, location).href;
      },
    },
    matchMedia: () => ({ matches: standalone }),
    launchQueue: queue
      ? {
          setConsumer(fn) {
            consumer = fn;
          },
        }
      : undefined,
  };
  app.top = app;
  const dispose = handleAppLaunches(
    app,
    (action) => calls.push(action),
    () => calls.push("settings"),
  );
  return {
    calls,
    location,
    dispose,
    launch: (path) => consumer?.({ targetURL: new URL(path, base).href }),
  };
}

test("reused window preserves the conversation on icon and mute launches", () => {
  const { calls, location, launch, dispose } = fixture("#room=general");
  launch("./");
  launch("?action=mute-1h");
  launch("?action=unmute");
  launch("#profile=index");
  assert.deepEqual(calls, ["mute-1h", "unmute", "settings"]);
  assert.equal(location.hash, "#room=general");
  launch("#room=other");
  assert.equal(location.hash, "#room=other");
  dispose();
  launch("?action=mute");
  assert.equal(calls.length, 3);
});

test("cold launches run once while subsequent identical shortcuts still work", () => {
  const { calls, location, launch } = fixture("?action=mute");
  launch("?action=mute");
  assert.deepEqual(calls, ["mute"]);
  assert.equal(location.href, base);
  launch("?action=mute");
  assert.deepEqual(calls, ["mute", "mute"]);
  assert.deepEqual(fixture("?action=mute", { queue: false }).calls, ["mute"]);
});

test("queued shortcuts require the exact app URL and standalone context", () => {
  const { calls, launch } = fixture("./");
  for (const url of [
    "https://other.example/app/?action=mute",
    "/?action=mute",
    "other?action=mute",
    "?action=mute&action=unmute",
    "?action=mute#room=x",
  ])
    launch(url);
  assert.deepEqual(calls, []);
  for (const options of [
    { standalone: false },
    { referrer: "https://other.example/" },
  ]) {
    const app = fixture("?action=mute", options);
    app.launch("?action=mute");
    app.launch("?action=unmute");
    assert.deepEqual(app.calls, []);
  }
});
