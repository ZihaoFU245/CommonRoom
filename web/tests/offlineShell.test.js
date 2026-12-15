import assert from "node:assert/strict";
import test from "node:test";
import { offlineShell } from "../src/offlineShell.ts";

test("online navigation repairs a failed precache without mixing builds", async (t) => {
  const scope = "https://chat.test/commonroom/";
  const asset = new URL("assets/entry.js", scope).href;
  const viewer = new URL("assets/PdfAttachmentPreview-test.js", scope).href;
  const worker = new URL("assets/pdf.worker.min-test.js", scope).href;
  const cache = new Map();
  const storage = {
    keys: async () => [],
    match: async (url) => cache.get(url)?.clone(),
    open: async () => ({
      keys: async () => [...cache.keys()].map((url) => new Request(url)),
      addAll: async (requests) => {
        assert.deepEqual(
          requests.map(({ url }) => url),
          [asset, viewer, worker],
        );
        cache.set(asset, new Response("app code"));
        cache.set(viewer, new Response("PDF viewer"));
        cache.set(worker, new Response("PDF worker"));
      },
      put: async (url, response) => cache.set(url, response),
    }),
  };
  const previous = globalThis.__commonroomShell;
  globalThis.__commonroomShell = {
    version: "original",
    paths: [
      "assets/entry.js",
      "assets/PdfAttachmentPreview-test.js",
      "assets/pdf.worker.min-test.js",
    ],
  };
  t.after(() => {
    globalThis.__commonroomShell = previous;
  });
  let online = false;
  let requests = 0;
  let deployed = "different";
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    if (!online) throw new TypeError("Network unavailable");
    return new Response(
      `<html><head><meta name="commonroom-build" content="${deployed}"></head></html>`,
    );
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
  assert.equal(await shell.ready(), true);
  const warmRequests = requests;
  deployed = "new release";
  assert.match(
    await (await shell.respond(navigation, waitUntil)).text(),
    /commonroom-cached-start/,
  );
  assert.equal(requests, warmRequests);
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
  for (const [url, code] of [
    [viewer, "PDF viewer"],
    [worker, "PDF worker"],
  ]) {
    assert.equal(
      await (await shell.respond(new Request(url), waitUntil)).text(),
      code,
    );
    cache.delete(url);
    assert.equal(await shell.ready(), false);
    cache.set(url, new Response(code));
  }
  assert.equal(requests, warmRequests);
  cache.delete(asset);
  assert.equal((await shell.respond(navigation, waitUntil)).status, 503);
});

test("a worker keeps the live tab's build through multiple activations", async (t) => {
  const scope = "https://chat.test/commonroom/";
  const prefix = `commonroom-shell:${scope}:`;
  const builds = ["live", "obsolete", "previous", "current"];
  const deleted = [];
  t.mock.property(globalThis, "__commonroomShell", {
    version: "current",
    paths: [],
  });
  const shell = offlineShell(scope, {
    keys: async () => builds.map((build) => prefix + build),
    delete: async (name) => deleted.push(name),
  });
  await shell.activate(new Set(["live"]));
  assert.deepEqual(deleted, [prefix + "obsolete"]);
});
