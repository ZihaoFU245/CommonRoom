import assert from "node:assert/strict";
import { notificationsMuted } from "../src/features/preferences/notificationMute.ts";
import test from "node:test";
import {
  consumeNotificationShortcut,
  readNotificationShortcut,
} from "../src/features/preferences/notificationShortcut.ts";

const launch = { standalone: true, topLevel: true, referrer: "" };

test("notification shortcuts accept only supported mute actions", () => {
  assert.equal(readNotificationShortcut("?action=mute-1h"), "mute-1h");
  assert.equal(readNotificationShortcut("?action=mute"), "mute");
  assert.equal(readNotificationShortcut("?action=unmute"), "unmute");
  assert.equal(readNotificationShortcut("?action=toggle"), undefined);
  assert.equal(
    readNotificationShortcut("?action=mute&action=unmute"),
    undefined,
  );
  assert.equal(readNotificationShortcut("?room=general"), undefined);
});

test("consuming a shortcut preserves other query parameters and the route", () => {
  const replaced = [];
  const shortcut = consumeNotificationShortcut(
    {
      pathname: "/chat/",
      search: "?action=mute&room=general",
      hash: "#profile=notifications",
    },
    {
      state: { from: "test" },
      replaceState(...args) {
        replaced.push(args);
      },
    },
    launch,
  );
  assert.equal(shortcut, "mute");
  assert.deepEqual(replaced, [
    [{ from: "test" }, "", "/chat/?room=general#profile=notifications"],
  ]);
});

test("unknown shortcut actions leave the URL untouched", () => {
  let calls = 0;
  const location = { pathname: "/", search: "?action=toggle", hash: "" };
  assert.equal(
    consumeNotificationShortcut(
      location,
      {
        state: null,
        replaceState() {
          calls++;
        },
      },
      launch,
    ),
    undefined,
  );
  assert.equal(calls, 0);
});

test("browser tabs, embedded pages and referred links ignore shortcuts", () => {
  for (const context of [
    { ...launch, standalone: false },
    { ...launch, topLevel: false },
    { ...launch, referrer: "https://example.org/" },
  ]) {
    for (const action of ["mute", "mute-1h", "unmute"]) {
      const url = new URL(`https://chat.example/?action=${action}`);
      assert.equal(
        consumeNotificationShortcut(
          url,
          { state: null, replaceState: assert.fail },
          context,
        ),
        undefined,
      );
    }
  }
});

test("a standalone unmute launch is consumed only once", () => {
  const url = new URL("https://chat.example/?action=unmute");
  const history = {
    state: null,
    replaceState(_state, _title, path) {
      url.href = new URL(path, url).href;
    },
  };
  assert.equal(consumeNotificationShortcut(url, history, launch), "unmute");
  assert.equal(url.search, "");
  assert.equal(consumeNotificationShortcut(url, history, launch), undefined);
});

test("hourly mute expires at its deadline without overriding permanent or legacy mute", () => {
  assert.equal(notificationsMuted("false", "true", "3600", 3599999), true);
  assert.equal(notificationsMuted("false", "true", "3600", 3600000), false);
  assert.equal(notificationsMuted("true", "true", "3600", 3600000), true);
  assert.equal(notificationsMuted(undefined, "false", "3600", 3600000), true);
  assert.equal(notificationsMuted("false", "false", undefined), false);
});
