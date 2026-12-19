import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasRememberedServerUrl,
  hasSavedServerUrl,
  loadDefaultServerUrl,
  normalizeServerUrl,
  rememberServerUrl,
  savedServerUrl,
  saveServerUrl,
  serverBaseUrl,
} from "../src/api/server.ts";
import { openStartupSession } from "../src/api/bootstrap.ts";
import { api } from "../src/api/client.ts";

function installServerEnv(t, baseURI = "https://ui.example.com/chat/") {
  const store = new Map();
  const originalDocument = globalThis.document;
  const originalStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalStorage)
      Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete globalThis.localStorage;
  });
  globalThis.document = { baseURI };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
      removeItem: (key) => store.delete(key),
    },
  });
  return store;
}

function startupDeps(overrides = {}) {
  return {
    signal: new AbortController().signal,
    isOnline: () => true,
    readOfflineAccount: async () => undefined,
    readOfflineSessionEnd: async () => undefined,
    connectAccountPreferences: async () => {},
    loadInitialAccount: async () => {
      throw new Error("unexpected live load");
    },
    loadDefaultServerUrl,
    serverBaseUrl,
    hasSavedServerUrl,
    hasRememberedServerUrl,
    rememberServerUrl,
    ...overrides,
  };
}

test("server addresses preserve prefixes and default to HTTPS", () => {
  assert.equal(
    normalizeServerUrl(" chat.example.com/server "),
    "https://chat.example.com/server/",
  );
  assert.equal(
    normalizeServerUrl("http://localhost:3000/chat///"),
    "http://localhost:3000/chat/",
  );
  for (const value of [
    "",
    "https://",
    "ftp://chat.example.com",
    "https://user:password@chat.example.com",
    "https://chat.example.com/?token=x",
    "https://chat.example.com/#x",
  ]) {
    assert.throws(() => normalizeServerUrl(value));
  }
});

test("server selection persists per UI deployment and directs credentialed API requests", async (t) => {
  installServerEnv(t, "https://ui.example.com/chat/");
  assert.equal(hasSavedServerUrl(), false);
  assert.equal(savedServerUrl(), "https://ui.example.com/chat/");
  saveServerUrl("chat.example.com/server");
  assert.equal(hasSavedServerUrl(), true);
  assert.equal(savedServerUrl(), "https://chat.example.com/server/");
  assert.equal(serverBaseUrl(), "https://chat.example.com/server/");
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, "https://chat.example.com/server/api/login");
    assert.equal(options.credentials, "include");
    return Response.json({ ok: true });
  });
  await api.login("alice", "password");
  saveServerUrl("");
  assert.equal(hasSavedServerUrl(), false);
  assert.equal(savedServerUrl(), "https://ui.example.com/chat/");
  globalThis.document.baseURI = "https://ui.example.com/other/";
  assert.equal(savedServerUrl(), "https://ui.example.com/other/");
  globalThis.localStorage.setItem = () => {
    throw new DOMException("denied", "SecurityError");
  };
  assert.throws(() => saveServerUrl("chat.example.com"), /could not be saved/);
});

test("SERVER.txt sets the default on a fresh browser while manual overrides take precedence", async (t) => {
  installServerEnv(t, "https://ui.example.com/configured/");
  let response = () => new Response("", { status: 200 });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: url.href, options });
    return response();
  });

  // Empty SERVER.txt defaults to same origin.
  assert.equal(
    await loadDefaultServerUrl(),
    "https://ui.example.com/configured/",
  );
  assert.equal(
    requests.at(-1).url,
    "https://ui.example.com/configured/SERVER.txt",
  );
  assert.equal(requests.at(-1).options.cache, "no-cache");
  assert.equal(requests.at(-1).options.credentials, "omit");
  assert.equal(requests.at(-1).options.redirect, "error");
  assert.equal(serverBaseUrl(), "https://ui.example.com/configured/");

  // Non-empty SERVER.txt sets the default (supports BOM and comments).
  response = () =>
    new Response("\uFEFF# Default backend\r\nchat.example.com/server\r\n", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  assert.equal(
    await loadDefaultServerUrl(),
    "https://chat.example.com/server/",
  );
  assert.equal(savedServerUrl(), "https://chat.example.com/server/");
  assert.equal(serverBaseUrl(), "https://chat.example.com/server/");
  assert.equal(hasSavedServerUrl(), false);

  // Non-text SPA fallbacks are ignored rather than corrupting the server URL.
  response = () =>
    new Response("<!doctype html><title>SPA</title>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  assert.equal(
    await loadDefaultServerUrl(),
    "https://chat.example.com/server/",
  );

  // Clearing SERVER.txt before first login restores same-origin default.
  response = () => new Response("   \n# commented out\n");
  assert.equal(
    await loadDefaultServerUrl(),
    "https://ui.example.com/configured/",
  );
  assert.equal(serverBaseUrl(), "https://ui.example.com/configured/");

  // User manual override takes precedence over SERVER.txt without fetching it.
  saveServerUrl("override.example.com/api");
  assert.equal(hasSavedServerUrl(), true);
  const requestsBefore = requests.length;
  response = () => new Response("https://next.example.com/api\n");
  assert.equal(
    await loadDefaultServerUrl(),
    "https://override.example.com/api/",
  );
  assert.equal(requests.length, requestsBefore);
  assert.equal(savedServerUrl(), "https://override.example.com/api/");
  assert.equal(serverBaseUrl(), "https://override.example.com/api/");

  // Clearing the manual override allows fresh loads to pick up SERVER.txt again.
  assert.equal(saveServerUrl(""), "https://ui.example.com/configured/");
  assert.equal(hasSavedServerUrl(), false);
  assert.equal(await loadDefaultServerUrl(), "https://next.example.com/api/");
  assert.equal(serverBaseUrl(), "https://next.example.com/api/");
});

test("warm cache hit opens immediately without waiting on any network RTT", async (t) => {
  const store = installServerEnv(t, "https://ui.example.com/warm-cache/");
  const cachedAccount = { account_access: { id: "alice-id" } };
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", () => {
    fetchCalls++;
    return new Promise(() => {});
  });

  // Even without any remembered server key yet (upgraded browser), a warm
  // offline account opens immediately with zero network requests and remembers
  // the active server.
  const outcome = await openStartupSession(
    startupDeps({
      readOfflineAccount: async (server) =>
        server === "https://ui.example.com/warm-cache/"
          ? cachedAccount
          : undefined,
    }),
  );
  assert.deepEqual(outcome, {
    kind: "cached",
    server: "https://ui.example.com/warm-cache/",
    account: cachedAccount,
  });
  assert.equal(fetchCalls, 0);
  assert.equal(
    store.get("commonroom-last-server:https://ui.example.com/warm-cache/"),
    "https://ui.example.com/warm-cache/",
  );
});

test("SERVER.txt applies only on a fresh browser; prior logins and manual overrides keep their server", async (t) => {
  installServerEnv(t, "https://ui.example.com/first-login/");
  let serverTxt = "https://first.example.com/chat\n";
  let serverTxtFetches = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url.href, "https://ui.example.com/first-login/SERVER.txt");
    serverTxtFetches++;
    return new Response(serverTxt, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  });

  // Fresh browser before any login: if SERVER.txt changes before first sign-in,
  // the new default is picked up.
  await assert.rejects(
    openStartupSession(
      startupDeps({
        loadInitialAccount: async () => {
          throw new Error("unauthorized");
        },
      }),
    ),
    /unauthorized/,
  );
  assert.equal(serverTxtFetches, 1);
  assert.equal(serverBaseUrl(), "https://first.example.com/chat/");
  assert.equal(hasRememberedServerUrl(), false);

  serverTxt = "https://updated-before-login.example.com/chat\n";
  const account = { account_access: { id: "alice-id" } };
  const observedLiveServers = [];
  const first = await openStartupSession(
    startupDeps({
      loadInitialAccount: async () => {
        observedLiveServers.push(serverBaseUrl());
        return account;
      },
    }),
  );
  assert.equal(serverTxtFetches, 2);
  assert.deepEqual(first, {
    kind: "live",
    server: "https://updated-before-login.example.com/chat/",
    account,
  });
  assert.deepEqual(observedLiveServers, [
    "https://updated-before-login.example.com/chat/",
  ]);
  assert.equal(hasRememberedServerUrl(), true);

  // Operator later changes SERVER.txt.
  serverTxt = "https://second.example.com/chat\n";

  // Logged-in warm start keeps the previously used server with zero network RTT.
  const warm = await openStartupSession(
    startupDeps({
      readOfflineAccount: async (server) =>
        server === "https://updated-before-login.example.com/chat/"
          ? account
          : undefined,
    }),
  );
  assert.equal(serverTxtFetches, 2);
  assert.deepEqual(warm, {
    kind: "cached",
    server: "https://updated-before-login.example.com/chat/",
    account,
  });

  // Even after signing out (no offline cache), a browser that logged in before
  // keeps its previously used server and ignores SERVER.txt changes.
  const signedOutServers = [];
  await assert.rejects(
    openStartupSession(
      startupDeps({
        loadInitialAccount: async () => {
          signedOutServers.push(serverBaseUrl());
          throw new Error("unauthorized");
        },
      }),
    ),
    /unauthorized/,
  );
  assert.equal(serverTxtFetches, 2);
  assert.deepEqual(signedOutServers, [
    "https://updated-before-login.example.com/chat/",
  ]);
  assert.equal(
    savedServerUrl(),
    "https://updated-before-login.example.com/chat/",
  );

  // Manual override takes priority over both remembered server and SERVER.txt.
  saveServerUrl("https://manual.example.com/chat");
  const manualServers = [];
  await assert.rejects(
    openStartupSession(
      startupDeps({
        loadInitialAccount: async () => {
          manualServers.push(serverBaseUrl());
          throw new Error("unauthorized");
        },
      }),
    ),
    /unauthorized/,
  );
  assert.equal(serverTxtFetches, 2);
  assert.deepEqual(manualServers, ["https://manual.example.com/chat/"]);
});
