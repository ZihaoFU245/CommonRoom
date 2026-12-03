import * as media from "../../src/features/conversation/mediaController.ts";
import { h, render } from "preact";
import { trackFocusInput } from "../../src/features/preferences/inputFocus.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { api } from "../../src/api/client.ts";
import "../../src/style.css";

// Keep lazy-load timing entries available after Vite serves the fixture modules.
performance.setResourceTimingBufferSize(2048);

export const tests = document.querySelector("#tests");

export const results = [];

// Settings use a healthy, empty media library unless a case supplies its own.
api.library = async () => ({
  items: [],
  next_cursor: null,
  usage: 0,
  quota: 1073741824,
  cleanup_bytes: 0,
  cleanup_objects: 0,
  oldest_cleanup: null,
  uploads_paused: false,
});

const testFilter = new URLSearchParams(location.search).get("test");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function dismissDialogBackdrop(dialog) {
  check(
    dialog.getAttribute("closedby") === "any",
    "the dialog opts into native backdrop dismissal",
  );
  // Synthetic clicks do not run the trusted native dialog behavior. Exercise the fallback.
  const prototype = HTMLDialogElement.prototype;
  const closedBy = Object.getOwnPropertyDescriptor(prototype, "closedBy");
  if (closedBy) delete prototype.closedBy;
  try {
    dialog.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        clientX: dialog.getBoundingClientRect().left - 1,
      }),
    );
  } finally {
    if (closedBy) Object.defineProperty(prototype, "closedBy", closedBy);
  }
}

export async function until(predicate, detail = () => "") {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end)
      throw new Error(
        `Timed out waiting for browser state ${predicate.toString()} ${detail()}`,
      );
    await sleep(10);
  }
}

export function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function probe(hook) {
  let result;
  function Probe() {
    result = hook();
    return h("span", { "data-probe": true });
  }
  const element = document.createElement("div");
  tests.append(element);
  return {
    update() {
      render(h(Probe), element);
    },
    get current() {
      return result;
    },
    close() {
      render(null, element);
      element.remove();
    },
  };
}

export async function test(name, run) {
  if (testFilter && !name.includes(testFilter)) return;
  window.currentBrowserTest = name;
  const originals = { ...api };
  const stopTracking = trackFocusInput();
  try {
    await run();
    results.push({ name });
  } catch (error) {
    results.push({ name, error: `${String(error)}\n${error.stack ?? ""}` });
  } finally {
    stopTracking();
    Object.assign(api, originals);
    render(null, tests);
    tests.replaceChildren();
    mediaStatusCache.clear();
    await media.invalidateMediaReads();
  }
}

export const message = (sequence) => ({
  id: `m-${sequence}`,
  sequence,
  time: sequence,
  from: "alice",
  to: null,
  text: "hello",
  reactions: {},
  reply: null,
  mentions: [],
});

export const empty = {
  kind: "snapshot",
  username: "alice",
  groups: [],
  permissions: [],
  account_access: { id: "alice-id", permissions: [], commands: [] },
  private_access: {},
  private_permissions: [],
  private_commands: [],
  policy_revision: 0,
  admin: false,
  users: [],
  online: [],
  rooms: [],
  direct: [],
  private_peers: [],
  commands: [],
  available_rooms: [],
  unread: {},
};
