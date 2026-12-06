import assert from "node:assert/strict";
import test from "node:test";
import {
  saveReloadDraft,
  takeReloadDraft,
} from "../src/features/conversation/reloadDraft.ts";

test("reload keeps ordinary drafts and omits password commands and aliases", (t) => {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "sessionStorage", original);
    else delete globalThis.sessionStorage;
  });
  const save = (draft, expanded = draft.trim()) =>
    saveReloadDraft(
      "alice",
      draft,
      expanded,
      "lobby",
      null,
      new Map(),
      undefined,
    );
  assert.equal(save("get milk"), true);
  assert.equal(takeReloadDraft("alice").draft, "get milk");

  for (const [draft, expanded] of [
    ["  /passwd old example"],
    ["/sudo /user passwd alice example"],
    ["/change old example", "/passwd old example"],
  ]) {
    assert.equal(save(draft, expanded), true);
    assert.equal(values.size, 0);
  }
});
