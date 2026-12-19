import assert from "node:assert/strict";
import test from "node:test";
import {
  readStorage,
  readStorageJson,
  removeStorage,
  writeStorage,
} from "../src/api/browserStorage.ts";

test("browser storage handles policy and quota failures at its boundary", (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  t.after(() => {
    if (descriptor)
      Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  assert.equal(readStorage("key"), null);
  assert.equal(writeStorage("key", "value"), false);
  assert.equal(removeStorage("key"), false);
  assert.equal(readStorageJson("key"), null);
  assert.equal(
    writeStorage("key", "value", {
      setItem() {
        throw new DOMException("Full", "QuotaExceededError");
      },
    }),
    false,
  );
  assert.equal(
    removeStorage("key", {
      removeItem() {
        throw new DOMException("Blocked", "SecurityError");
      },
    }),
    false,
  );
});

test("invalid stored JSON uses defaults but unexpected failures propagate unchanged", () => {
  assert.equal(readStorageJson("key", { getItem: () => "broken" }), null);
  assert.deepEqual(readStorageJson("key", { getItem: () => '{"value":1}' }), {
    value: 1,
  });
  const failure = new Error("Programming error");
  const broken = {
    getItem() {
      throw failure;
    },
    setItem() {
      throw failure;
    },
    removeItem() {
      throw failure;
    },
  };
  assert.throws(
    () => readStorage("key", broken),
    (error) => error === failure,
  );
  assert.throws(
    () => readStorageJson("key", broken),
    (error) => error === failure,
  );
  assert.throws(
    () => writeStorage("key", "value", broken),
    (error) => error === failure,
  );
  assert.throws(
    () => removeStorage("key", broken),
    (error) => error === failure,
  );
});
