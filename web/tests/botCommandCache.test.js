import assert from "node:assert/strict";
import test from "node:test";
import {
  BotCommandCache,
  BOT_COMMAND_REFRESH_MS,
} from "../src/features/conversation/botCommandCache.ts";
import { ApiError } from "../src/api/client.ts";
const bots = [
  {
    account_id: "helper",
    username: "helper",
    commands: [{ name: "/ping", usage: "/ping", description: "Ping" }],
  },
];
const settle = () => new Promise((resolve) => setImmediate(resolve));
function fixture() {
  const requests = [];
  const cache = new BotCommandCache(
    (signal) =>
      new Promise((resolve, reject) =>
        requests.push({ signal, resolve, reject }),
      ),
    () => {},
  );
  return { cache, requests };
}
const directory = (...ids) => ({
  conversations: ids.map((conversation_id) => ({ conversation_id, bots })),
});
test("one request covers hundreds of conversations and selection needs no additional reads", async () => {
  const { cache, requests } = fixture();
  const rooms = new Map(
    Array.from({ length: 200 }, (_, i) => [String(i), "members"]),
  );
  cache.refresh(rooms, new Map());
  assert.equal(requests.length, 1);
  requests[0].resolve(directory(...rooms.keys()));
  await settle();
  for (const id of rooms.keys()) {
    assert.deepEqual(cache.get(id, "members"), bots);
    cache.refresh(new Map(rooms), new Map());
  }
  assert.equal(requests.length, 1);
  cache.stop();
});
test("refresh is cached for 1 hour; catalogue changes invalidate the batch immediately", async (t) => {
  assert.equal(BOT_COMMAND_REFRESH_MS, 3_600_000);
  const original = Date.now;
  let now = original();
  Date.now = () => now;
  t.after(() => {
    Date.now = original;
  });
  const { cache, requests } = fixture();
  const rooms = new Map([
    ["a", "members"],
    ["b", "members"],
  ]);
  cache.refresh(rooms, new Map());
  requests[0].resolve(directory("a", "b"));
  await settle();
  now += BOT_COMMAND_REFRESH_MS - 1;
  cache.refresh(rooms, new Map());
  assert.equal(requests.length, 1);
  now++;
  cache.refresh(rooms, new Map());
  assert.equal(requests.length, 2);
  assert.deepEqual(cache.get("a", "members"), bots);
  requests[1].resolve(directory("a", "b"));
  await settle();
  cache.refresh(rooms, new Map([["a", 1]]));
  assert.equal(requests.length, 3);
  requests[2].resolve(directory("a"));
  await settle();
  assert.equal(cache.get("b", "members"), undefined);
  cache.stop();
});
test("stale batches cannot restore revoked conversations or overwrite new catalogues", async () => {
  const { cache, requests } = fixture();
  cache.refresh(new Map([["a", "old"]]), new Map());
  cache.refresh(new Map([["b", "new"]]), new Map());
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve(directory("b"));
  await settle();
  requests[0].resolve(directory("a"));
  await settle();
  assert.equal(cache.get("a", "old"), undefined);
  assert.deepEqual(cache.get("b", "new"), bots);
  cache.stop();
});
test("network failures preserve cached suggestions and back off; authoritative denials clear them", async (t) => {
  const original = Date.now;
  let now = original();
  Date.now = () => now;
  t.after(() => {
    Date.now = original;
  });
  const { cache, requests } = fixture();
  const rooms = new Map([["a", "members"]]);
  cache.refresh(rooms, new Map());
  requests[0].resolve(directory("a"));
  await settle();
  const versions = new Map([["a", 1]]);
  cache.refresh(rooms, versions);
  requests[1].reject(new Error("offline"));
  await settle();
  for (let i = 0; i < 20; i++) cache.refresh(rooms, versions);
  assert.equal(requests.length, 2);
  assert.deepEqual(cache.get("a", "members"), bots);
  now += 30000;
  cache.refresh(rooms, versions);
  requests[2].reject(new ApiError(403, "revoked"));
  await settle();
  assert.equal(cache.get("a", "members"), undefined);
  cache.stop();
});

test("catalogue version changes cannot bypass an outage backoff", async (t) => {
  const original = Date.now;
  let now = original();
  Date.now = () => now;
  t.after(() => {
    Date.now = original;
  });
  const { cache, requests } = fixture();
  const rooms = new Map([["a", "members"]]);
  cache.refresh(rooms, new Map());
  requests[0].reject(new Error("offline"));
  await settle();
  for (let version = 1; version <= 20; version++) {
    cache.refresh(rooms, new Map([["a", version]]));
  }
  assert.equal(requests.length, 1);
  now += 30000;
  cache.refresh(rooms, new Map([["a", 21]]));
  assert.equal(requests.length, 2);
  cache.stop();
});

test("unchanged directories back off polling and version frames still refresh immediately", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { cache, requests } = fixture();
  const rooms = new Map([["a", "members"]]);
  cache.refresh(rooms, new Map());
  requests[0].resolve(directory("a"));
  await settle();
  now += BOT_COMMAND_REFRESH_MS;
  cache.refresh(rooms, new Map());
  requests[1].resolve(directory("a"));
  await settle();
  now += BOT_COMMAND_REFRESH_MS;
  cache.refresh(rooms, new Map());
  assert.equal(requests.length, 2, "unchanged data doubles the polling delay");
  cache.refresh(rooms, new Map([["a", 1]]));
  assert.equal(
    requests.length,
    3,
    "socket invalidations bypass idle polling delay",
  );
  cache.stop();
});

test("subscriber failures are reported without entering network backoff", async (t) => {
  const failure = new Error("Broken subscriber");
  const reports = t.mock.method(console, "error", () => {});
  let requests = 0;
  const cache = new BotCommandCache(
    async () => {
      requests++;
      return directory("a");
    },
    () => {
      throw failure;
    },
  );
  const rooms = new Map([["a", "members"]]);
  cache.refresh(rooms, new Map());
  await settle();
  cache.refresh(rooms, new Map([["a", 1]]));
  await settle();
  assert.equal(
    requests,
    2,
    "catalogue invalidation is not suppressed as a network outage",
  );
  assert.equal(reports.mock.calls[0].arguments[1], failure);
  cache.stop();
});

test("available=false and empty conversation maps skip fetches and clear cached commands", async () => {
  const { cache, requests } = fixture();
  const rooms = new Map([["a", "members"]]);
  cache.refresh(rooms, new Map(), false);
  assert.equal(
    requests.length,
    0,
    "server confirming no bot commands skips startup fetch",
  );
  cache.refresh(new Map(), new Map(), true);
  assert.equal(
    requests.length,
    0,
    "empty conversation set does not fetch bot commands",
  );
  cache.refresh(rooms, new Map(), true);
  assert.equal(requests.length, 1);
  requests[0].resolve(directory("a"));
  await settle();
  assert.deepEqual(cache.get("a", "members"), bots);
  cache.refresh(rooms, new Map(), false);
  assert.equal(
    requests.length,
    1,
    "clearing on empty signal requires no HTTP fetch",
  );
  assert.equal(cache.get("a", "members"), undefined);
  cache.refresh(rooms, new Map(), true, 1);
  assert.equal(requests.length, 2, "reconnect generation refreshes once");
  cache.stop();
});

test("identical commands notify subscribers when membership changes", async (t) => {
  const changed = t.mock.fn();
  const cache = new BotCommandCache(async () => directory("a"), changed);
  cache.refresh(new Map([["a", "old"]]), new Map());
  await settle();
  assert.equal(changed.mock.callCount(), 1);
  const rooms = new Map([["a", "new"]]);
  cache.refresh(rooms, new Map());
  assert.equal(cache.get("a", "new"), undefined);
  await settle();
  assert.deepEqual(cache.get("a", "new"), bots);
  assert.equal(changed.mock.callCount(), 2);
  cache.refresh(rooms, new Map([["a", 1]]));
  await settle();
  assert.equal(changed.mock.callCount(), 2, "unchanged entries stay quiet");
  cache.stop();
});
