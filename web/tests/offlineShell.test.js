import assert from "node:assert/strict";
import test from "node:test";
import { offlineShell } from "../src/offlineShell.ts";

test("online navigation repairs a failed precache without mixing builds", async (t) => {
  const scope = "https://chat.test/commonroom/";
  const asset = new URL("assets/entry.js", scope).href;
  const cache = new Map();
  const storage = {
    keys: async () => [],
    match: async (url) => cache.get(url)?.clone(),
    open: async () => ({
      addAll: async (requests) => {
        assert.deepEqual(
          requests.map(({ url }) => url),
          [asset],
        );
        cache.set(asset, new Response("app code"));
      },
      put: async (url, response) => cache.set(url, response),
    }),
  };
  const previous = globalThis.__commonroomShell;
  globalThis.__commonroomShell = {
    version: "original",
    paths: ["assets/entry.js"],
  };
  t.after(() => {
    globalThis.__commonroomShell = previous;
  });
  let online = false;
  let deployed = "different";
  t.mock.method(globalThis, "fetch", async () => {
    if (!online) throw new TypeError("Network unavailable");
    return new Response(`<meta name="commonroom-build" content="${deployed}">`);
  });
  const shell = offlineShell(scope, storage);
  const navigation = {
    method: "GET",
    mode: "navigate",
    url: scope,
    signal: new AbortController().signal,
  };
  const pending = [];
  const waitUntil = (work) => pending.push(work);
  await assert.rejects(shell.install(), /Network unavailable/);

  online = true;
  assert.match(
    await (await shell.respond(navigation, waitUntil)).text(),
    /different/,
  );
  await Promise.all(pending.splice(0));
  assert.equal(cache.size, 0);

  deployed = "original";
  assert.match(
    await (await shell.respond(navigation, waitUntil)).text(),
    /original/,
  );
  await Promise.all(pending.splice(0));
  online = false;
  assert.match(
    await (await shell.respond(navigation, waitUntil)).text(),
    /original/,
  );
  assert.equal(
    await (
      await shell.respond({ method: "GET", url: asset }, waitUntil)
    ).text(),
    "app code",
  );
});
