import assert from "node:assert/strict";
import test from "node:test";
import {
  readComposerDraft,
  saveComposerDraft,
} from "../src/features/conversation/composerCache.ts";

function fixture() {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  return {
    read: (identity, view, aliases = {}) =>
      readComposerDraft(identity, view, aliases, storage),
    save: (identity, view, text, aliases = {}) =>
      saveComposerDraft(identity, view, text, aliases, storage),
    values,
  };
}

test("composer drafts are isolated by conversation, account and server", () => {
  const { read, save } = fixture();
  save("server-a/alice", "room-a", "hello");
  save("server-a/alice", "__proto__", "other room");
  save("server-a/bob", "room-a", "other account");
  save("server-b/alice", "room-a", "other server");
  assert.equal(read("server-a/alice", "room-a"), "hello");
  assert.equal(read("server-a/alice", "__proto__"), "other room");
  assert.equal(read("server-a/alice", "missing"), "");
  assert.equal(read("server-a/bob", "room-a"), "other account");
  assert.equal(read("server-b/alice", "room-a"), "other server");
});

test("cleared and sensitive drafts leave no cached command arguments", () => {
  const { read, save, values } = fixture();
  for (const text of [
    "",
    "  ",
    "  /passwd old secret",
    "/sudo /pw old secret",
  ]) {
    save("a", "room", "previous draft");
    save("a", "room", text, { "/pw": "/user passwd" });
    assert.equal(read("a", "room"), "");
    assert.ok(![...values.values()].some((value) => value.includes("secret")));
  }
});

test("the newest forty conversations are retained", () => {
  const { read, save } = fixture();
  for (let index = 0; index < 45; index++)
    save("a", `room-${index}`, `draft ${index}`);
  assert.equal(read("a", "room-44"), "draft 44");
  assert.equal(read("a", "room-0"), "");
});
