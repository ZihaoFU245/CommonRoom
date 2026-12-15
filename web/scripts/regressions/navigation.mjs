import {
  connectPreferences,
  disconnectPreferences,
  flushPreferences,
  receivePreferences,
} from "../../src/features/preferences/account.ts";
import { useChatListPreferences } from "../../src/hooks/useChatListPreferences.ts";
import { h, render } from "preact";
import { useAppViewport } from "../../src/hooks/useAppViewport.ts";
import {
  mobileLayout,
  prefersManualTextInput,
} from "../../src/features/preferences/inputFocus.ts";
import { useSettingsMotion } from "../../src/hooks/useSettingsMotion.ts";
import { Chat } from "../../src/components/Chat.tsx";
import { AppErrorBoundary } from "../../src/components/AppErrorBoundary.tsx";
import { ProfileStickerPreview } from "../../src/components/ProfileStickers.tsx";
import { api } from "../../src/api/client.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { defaultSeeds } from "../../src/features/preferences/palette.ts";
import { applyAppearance } from "../../src/features/preferences/appearance.ts";
import {
  tests,
  sleep,
  check,
  until,
  deferred,
  test,
  empty,
  message,
  dismissDialogBackdrop,
} from "./harness.mjs";

import { page, sticker } from "./library-fixtures.mjs";

export async function navigationRegressions() {
  await test("profile sticker placeholders retain measured widths on reopening", async () => {
    const load = httpImageCache.load;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    const item = {
      ...sticker,
      media_id: "77f3a5ab-1a45-4fdc-8df9-4626383ab7b8",
    };
    const image = new Blob(
      ['<svg xmlns="http://www.w3.org/2000/svg" width="180" height="100"/>'],
      { type: "image/svg+xml" },
    );
    try {
      let measuredWidth;
      for (const reopening of [false, true]) {
        const pending = deferred();
        httpImageCache.load = async () => {
          await pending.promise;
          return URL.createObjectURL(image);
        };
        render(h(ProfileStickerPreview, { items: [item] }), tests);
        const tile = tests.querySelector(".profile-sticker-preview-tile");
        const before = tile.getBoundingClientRect();
        check(
          tile.matches(".is-loading") &&
            !tile.querySelector("img") &&
            before.height > 0 &&
            before.width === (reopening ? measuredWidth : before.height),
          "the loading placeholder reserves a square or the previously measured width",
        );
        pending.resolve();
        await until(() => !tile.matches(".is-loading"));
        const after = tile.getBoundingClientRect();
        const preview = tile.querySelector("img").getBoundingClientRect();
        check(
          after.width > after.height &&
            after.height === before.height &&
            preview.width === after.width &&
            preview.height === after.height,
          "the landscape image fits the tile and preserves the strip height",
        );
        if (reopening)
          check(
            after.width === before.width,
            "the image fits the cached placeholder",
          );
        measuredWidth = after.width;
        render(null, tests);
      }
    } finally {
      render(null, tests);
      httpImageCache.load = load;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });

  await test("profile uses the chat pane and separates sticker previews from management", async () => {
    const url = location.href;
    const entry = history.state;
    const sidebar = localStorage.getItem("commonroom-sidebar-open");
    const narrow = matchMedia(mobileLayout).matches;
    history.replaceState(null, "", location.pathname + location.search);
    localStorage.setItem("commonroom-sidebar-open", "true");
    api.library = async () => page([sticker]);
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    try {
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: empty,
          onLogout() {},
          appearance: {
            theme: "light",
            setTheme() {},
            seeds: defaultSeeds,
            setSeeds() {},
          },
        }),
        tests,
      );
      const trigger = tests.querySelector(".settings-toggle");
      const identity = tests.querySelector(".profile-identity");
      check(
        !identity.querySelector("button"),
        "the account identity is passive",
      );
      check(
        identity.children.length === 1 &&
          identity.firstElementChild.matches(".profile-name"),
        "the sidebar shows only the account name and role without an avatar",
      );
      trigger.click();
      await until(() =>
        tests.querySelector(".conversation-pane #user-profile"),
      );
      const pane = tests.querySelector("#user-profile");
      check(
        !pane.closest("dialog"),
        "the profile is a page in the conversation pane",
      );
      check(
        tests.querySelector(".conversation-pane > main").inert,
        "chat is inactive beneath the profile",
      );
      check(
        trigger.checkVisibility() !== narrow,
        "the desktop sidebar stays available",
      );
      await until(() => pane.querySelector(".profile-sticker-preview li"));
      const storage = pane.querySelector(
        ".profile-stickers-summary > .library-quota",
      );
      check(
        storage?.querySelector('[role="progressbar"]') &&
          !storage.closest(".conversation-settings-rows"),
        "the storage widget appears above Settings",
      );
      check(
        !pane.querySelector(".profile-stickers"),
        "sticker management is absent from the overview",
      );
      const row = pane.querySelector('[data-profile-page="stickers"]');
      row.click();
      await until(() => pane.querySelector('[aria-label="Preview wave.gif"]'));
      check(
        pane.querySelector("h1").textContent === "Stickers" &&
          !pane.querySelector(".profile-sticker-preview").checkVisibility() &&
          !storage.checkVisibility() &&
          !pane.querySelector('.profile-stickers [role="progressbar"]'),
        "the Stickers row opens management inside the same pane",
      );
      history.back();
      await until(() => document.activeElement === row);
      pane.querySelector('[aria-label="Close profile"]').click();
      await until(() => !tests.querySelector("#user-profile"));
      check(
        document.activeElement === trigger,
        "closing the profile restores focus",
      );
      location.hash = "settings=security";
      await new Promise((resolve) =>
        window.addEventListener("hashchange", resolve, { once: true }),
      );
      check(
        !tests.querySelector("#user-profile"),
        "legacy settings fragments do not open a page",
      );
    } finally {
      render(null, tests);
      history.replaceState(entry, "", url);
      if (sidebar === null) localStorage.removeItem("commonroom-sidebar-open");
      else localStorage.setItem("commonroom-sidebar-open", sidebar);
    }
  });

  await test("pane rendering errors leave the surrounding UI active and reset on navigation", async () => {
    function Pane({ route }) {
      if (route === "broken") throw new Error("Broken settings fixture");
      return h("p", null, "Security settings");
    }
    const show = (route) =>
      render(
        h("div", null, [
          h("button", { id: "outside-pane" }, "Conversations"),
          h(
            AppErrorBoundary,
            {
              scope: "Profile (fixture)",
              resetKey: route,
              fallback: h("p", { role: "alert" }, "Couldn’t open settings"),
            },
            h(Pane, { route }),
          ),
        ]),
        tests,
      );
    show("broken");
    await until(() => tests.querySelector('[role="alert"]'));
    const outside = tests.querySelector("#outside-pane");
    outside.focus();
    check(
      document.activeElement === outside,
      "the rest of the app stays active",
    );
    show("security");
    await until(() => tests.textContent.includes("Security settings"));
    check(
      !tests.querySelector('[role="alert"]') &&
        tests.querySelector("#outside-pane") === outside,
      "the next page renders without remounting surrounding controls",
    );
  });

  await test("account pins follow remote updates and retain stable identities across renames", async () => {
    const movePin = api.movePin;
    let revision = 0;
    let values = {};
    const save = async (patch, initialize) => {
      for (const [key, value] of Object.entries(patch)) {
        if (!initialize || !Object.hasOwn(values, key)) values[key] = value;
      }
      return {
        values: { ...values },
        sync: { instance: "pin-fixture", revision: ++revision },
      };
    };
    api.movePin = async (id, neighbor, direction) => {
      check(
        id === "stable-private" &&
          neighbor === "stable-room" &&
          direction === "up",
        "cloud reordering sends the stable IDs and requested direction",
      );
      return save(
        {
          "pinned.stable-private": values["pinned.stable-room"],
          "pinned.stable-room": values["pinned.stable-private"],
        },
        false,
      );
    };
    await connectPreferences("pin-sync-fixture", save);
    let preferences;
    const state = {
      ...empty,
      preferences: {},
      account_access: { ...empty.account_access, id: "pin-sync-fixture" },
      rooms: [{ ...empty.rooms[0], name: "old", id: "stable-room" }],
      private_access: { "@bob": { id: "stable-private" } },
    };
    function Probe({ snapshot }) {
      preferences = useChatListPreferences(snapshot);
      return null;
    }
    try {
      render(h(Probe, { snapshot: state }), tests);
      await sleep(100);
      preferences.change("pinned", "old", true);
      preferences.change("pinned", "@bob", true);
      await until(() => preferences.pinPosition("@bob") !== undefined);
      check(
        preferences.pinPosition("old") < preferences.pinPosition("@bob"),
        "rapid pin actions retain order",
      );
      await flushPreferences();
      await preferences.movePin("@bob", "old", "up");
      await until(() => preferences.comparePins("@bob", "old") < 0);
      render(null, tests);
      await connectPreferences("pin-sync-fixture", save);
      render(
        h(Probe, {
          snapshot: { ...state, rooms: [{ ...state.rooms[0], name: "new" }] },
        }),
        tests,
      );
      await until(() => preferences.pinPosition("new") !== undefined);
      check(
        preferences.pinPosition("old") === undefined &&
          preferences.comparePins("@bob", "new") < 0,
        "pin order survives a new session and a renamed room",
      );
      receivePreferences(await save({ "pinned.stable-room": "false" }, false));
      await until(() => preferences.pinPosition("new") === undefined);
      check(
        preferences.pinPosition("@bob") !== undefined,
        "remote unpin preserves another chat's pin",
      );
      preferences.change("pinned", "@bob", false);
      await flushPreferences();
      render(null, tests);
      await connectPreferences("pin-sync-fixture", save);
      render(h(Probe, { snapshot: state }), tests);
      await sleep(100);
      check(
        preferences.pinPosition("@bob") === undefined,
        "unpin survives a new preference session",
      );
    } finally {
      render(null, tests);
      disconnectPreferences();
      api.movePin = movePin;
    }
  });
  await test("keyboard viewport pan keeps the sidebar anchored and the composer visible", async () => {
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const visual = Object.assign(new EventTarget(), {
      height: innerHeight,
      offsetTop: 0,
      scale: 1,
    });
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: visual,
    });
    const narrow = matchMedia(mobileLayout).matches;
    const app = document.createElement("div");
    app.id = "app";
    document.body.append(app);
    function ViewportLayout() {
      useAppViewport();
      return h(
        "div",
        { class: narrow ? "chat-shell" : "chat-shell navigation-open" },
        h(
          "div",
          { class: "chat-layout" },
          h("aside", { class: "sidebar visible" }, "Conversations"),
          h(
            "div",
            { class: "conversation-pane" },
            h(
              "section",
              { class: "conversation" },
              h("header", { class: "chat-header" }, "Room"),
              h("div", { class: "message-list" }, "Messages"),
              h("div", { class: "composer-area" }, h("textarea")),
            ),
          ),
        ),
      );
    }
    try {
      render(h(ViewportLayout), app);
      const bounds = (selector) =>
        app.querySelector(selector).getBoundingClientRect();
      const sidebarHeight = bounds(".sidebar").height;
      const historyHeight = bounds(".message-list").height;
      check(
        getComputedStyle(document.documentElement).overflowY === "hidden",
        "the chat document cannot scroll vertically",
      );
      visual.height -= 300;
      visual.dispatchEvent(new Event("resize"));
      await until(
        () => bounds(".conversation").height === visual.height,
        () =>
          `measured ${bounds(".conversation").height}px, expected ${visual.height}px`,
      );
      visual.offsetTop = 230;
      visual.dispatchEvent(new Event("scroll"));
      await until(() => bounds(".chat-shell").top === visual.offsetTop);
      if (!narrow) {
        check(
          bounds(".sidebar").top === visual.offsetTop &&
            bounds(".sidebar").height === sidebarHeight,
          "the keyboard leaves the sidebar layout in place",
        );
      }
      check(
        bounds(".message-list").height === historyHeight - 300,
        "the timeline takes up the keyboard resize",
      );
      check(
        bounds(".composer-area").bottom === visual.offsetTop + visual.height,
        "the composer sits at the visible bottom",
      );
      Object.assign(visual, { height: innerHeight, offsetTop: 0 });
      visual.dispatchEvent(new Event("resize"));
      await until(
        () =>
          bounds(".conversation").top === 0 &&
          bounds(".message-list").height === historyHeight,
      );
    } finally {
      render(null, app);
      app.remove();
      if (original) Object.defineProperty(window, "visualViewport", original);
      else delete window.visualViewport;
    }
  });

  await test("Safari touch styles preserve Chrome defaults", async () => {
    const root = document.documentElement;
    try {
      check(
        getComputedStyle(root).touchAction === "auto",
        "Chrome keeps its default touch action",
      );
      root.setAttribute("data-ios-safari", "");
      check(
        getComputedStyle(root).touchAction === "manipulation",
        "Safari disables double-tap zoom while preserving panning and pinch zoom",
      );
    } finally {
      root.removeAttribute("data-ios-safari");
    }
  });

  await test("settings motion follows reduced-motion changes and cancels active transitions", async () => {
    const original = window.matchMedia;
    const listeners = new Set();
    let reduced = true,
      show = false;
    window.matchMedia = (query) =>
      query === "(prefers-reduced-motion: reduce)"
        ? {
            get matches() {
              return reduced;
            },
            addEventListener(_type, listener) {
              listeners.add(listener);
            },
            removeEventListener(_type, listener) {
              listeners.delete(listener);
            },
          }
        : original.call(window, query);
    function Motion() {
      const container = useSettingsMotion();
      return h(
        "div",
        { ref: container },
        show ? h("span", { id: "motion-probe" }, "Options") : null,
      );
    }
    try {
      render(h(Motion), tests);
      await sleep(70);
      show = true;
      render(h(Motion), tests);
      await sleep(30);
      check(
        tests.querySelector("#motion-probe").getAnimations().length === 0,
        "reduced motion skips option animations",
      );
      show = false;
      render(h(Motion), tests);
      await sleep(30);
      reduced = false;
      for (const listener of listeners) listener();
      await sleep(70);
      show = true;
      render(h(Motion), tests);
      await until(() =>
        tests
          .querySelector("#motion-probe")
          ?.getAnimations()
          .some((animation) => animation.playState === "running"),
      );
      reduced = true;
      for (const listener of listeners) listener();
      check(
        !tests
          .querySelector("#motion-probe")
          .getAnimations()
          .some((animation) => animation.playState === "running"),
        "enabling reduced motion cancels in-flight transitions",
      );
    } finally {
      render(null, tests);
      window.matchMedia = original;
    }
  });

  await test("text editors only take automatic focus for desktop input", async () => {
    const { AccountEditor } =
      await import("../../src/components/settings/AccountEditor.tsx");
    const { AliasSettings } =
      await import("../../src/components/AliasSettings.tsx");
    const state = {
      ...empty,
      account_access: {
        ...empty.account_access,
        commands: [],
        permissions: ["w:account.rename.own", "w:account.password.own"],
      },
    };
    const desktop = !prefersManualTextInput();
    async function checkEditor(selector, shouldFocus) {
      await until(() => tests.querySelector(selector));
      const field = tests.querySelector(selector);
      if (shouldFocus) await until(() => document.activeElement === field);
      else {
        // Let the newly mounted editor's focus effect run before checking.
        await sleep(100);
        check(document.activeElement !== field, `${selector} stays unfocused`);
      }
    }
    for (const [editor, input] of [
      ["rename", "name"],
      ["displayname", "displayname"],
      ["password", "old-password"],
    ]) {
      render(h(AccountEditor, { state }), tests);
      tests.querySelector(`[aria-controls="account-${editor}-editor"]`).click();
      await checkEditor(`#account-${input}`, desktop);
      render(null, tests);
    }
    render(h(AliasSettings, { aliases: {} }), tests);
    check(
      tests.querySelector("#alias-name") &&
        !tests.querySelector(".alias-list") &&
        !tests.textContent.includes("Saved aliases"),
      "An empty alias editor shows only the form",
    );
    render(h(AliasSettings, { aliases: { "/example": "/help" } }), tests);
    const edit = tests.querySelector('[aria-label="Edit /example"]');
    edit.click();
    await checkEditor("#alias-name", desktop);
    edit.focus();
    edit.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "touch",
        isPrimary: true,
      }),
    );
    edit.click();
    await checkEditor("#alias-name", false);
    check(
      tests.querySelector("#alias-name").value === "/example",
      "Edit loads the saved alias",
    );
  });

  await test("chat actions pin rows and mark them unread on desktop and mobile", async () => {
    const { serverBaseUrl } = await import("../../src/api/server.ts");
    const Socket = window.WebSocket;
    const read = api.read;
    const url = location.href;
    const sidebar = localStorage.getItem("commonroom-sidebar-open");
    const account = "chat-row-actions-fixture";
    const storageKey = `commonroom-chat-list:${JSON.stringify([serverBaseUrl(), account])}`;
    let socket;
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        socket = this;
      }
      close() {
        this.readyState = 3;
      }
    };
    localStorage.setItem("commonroom-sidebar-open", "true");
    history.replaceState(null, "", location.pathname + location.search);
    const mobile = matchMedia(mobileLayout).matches;
    const startTransition = document.startViewTransition;
    let chatTransition;
    const state = {
      ...empty,
      account_access: { ...empty.account_access, id: account },
      rooms: ["alpha", "beta", "gamma"].map((name) => ({
        id: name,
        name,
        owner: "alice",
        permissions: ["w:message.create"],
        commands: [],
        members: ["alice"],
        messages: [],
      })),
      unread: {
        gamma: { count: 2, first: 5, through: 6, oldest: 1, revision: 1 },
      },
    };
    const reads = [];
    api.read = async (view, through) => {
      reads.push([view, through]);
      socket.onmessage({
        data: JSON.stringify({
          kind: "read",
          unread: {
            ...state.unread,
            [view]: { ...state.unread[view], count: 0, first: null },
          },
        }),
      });
      return { ok: true };
    };
    const mount = (snapshot = state) =>
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: snapshot,
          onLogout() {},
          appearance: {
            theme: "light",
            setTheme() {},
            seeds: defaultSeeds,
            setSeeds() {},
          },
        }),
        tests,
      );
    const rows = () => [...tests.querySelectorAll(".chat-list-row")];
    const findRow = (name) =>
      rows().find(
        (row) => row.querySelector(".chat-row-name").textContent === name,
      );
    const button = (name) => findRow(name).querySelector(".room-link");
    const center = (element) => {
      const bounds = element.getBoundingClientRect();
      return bounds.left + bounds.width / 2;
    };
    const menuAction = (label) =>
      [...document.querySelectorAll(".message-action-items button")].find(
        (item) => item.textContent.trim() === label,
      );
    const touch = (row, type, y = 70) =>
      row.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "touch",
          pointerId: 21,
          isPrimary: true,
          clientX: 45,
          clientY: y,
        }),
      );
    async function open(name, firstAction, context = false) {
      const row = button(name);
      if (mobile) {
        touch(row, "pointerdown");
        check(
          getComputedStyle(row).backgroundColor === "rgba(0, 0, 0, 0)",
          "touch-down leaves the mobile chat row unhighlighted",
        );
      } else if (context) {
        check(
          !row.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              button: 2,
              clientX: 40,
              clientY: 60,
            }),
          ),
          "right-click replaces the browser context menu",
        );
      } else {
        findRow(name)
          .querySelector(".chat-row-more")
          .dispatchEvent(
            new MouseEvent("click", {
              bubbles: true,
              cancelable: true,
              detail: 1,
            }),
          );
      }
      await until(
        () => menuAction(firstAction),
        () => firstAction,
      );
      if (mobile) {
        touch(row, "pointerup");
        row.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            detail: 1,
          }),
        );
        check(
          !location.hash &&
            menuAction(firstAction) &&
            getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)" &&
            getComputedStyle(row.querySelector(".chat-row-icon"))
              .backgroundColor !== getComputedStyle(row).backgroundColor,
          "releasing a long press leaves the menu and its row highlight in place",
        );
      }
      return menuAction(firstAction);
    }
    try {
      mount();
      await until(() => findRow("beta"));
      await sleep(100);
      if (matchMedia("(prefers-reduced-motion: no-preference)").matches) {
        const viewport = tests.querySelector(".sidebar .navigation");
        const content = viewport.querySelector(".conversation-list");
        const start = content.getBoundingClientRect().top;
        if (mobile) {
          await until(() => viewport.hasAttribute("data-short-chat-list"));
          const row = button("beta");
          touch(row, "pointerdown");
          touch(row, "pointermove", 95);
          const shortPull = content.getBoundingClientRect().top - start;
          touch(row, "pointermove", 145);
          const longPull = content.getBoundingClientRect().top - start;
          check(
            shortPull >= 10 &&
              longPull >= 28 &&
              longPull > shortPull &&
              longPull < 56,
            "a short mobile list follows a downward swipe with increasing resistance",
          );
          touch(row, "pointerup");
          row.dispatchEvent(
            new MouseEvent("click", {
              bubbles: true,
              cancelable: true,
              detail: 1,
            }),
          );
          check(!location.hash, "the swipe does not also open the chat");
        } else {
          check(
            viewport.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                deltaY: -100,
              }),
            ) &&
              !viewport.hasAttribute("data-short-chat-list") &&
              content.getBoundingClientRect().top === start,
            "a desktop trackpad swipe keeps the short list still",
          );
        }
        await until(
          () => Math.abs(content.getBoundingClientRect().top - start) < 0.5,
        );
      }
      if (!mobile) {
        const unreadRow = findRow("gamma");
        const badge = unreadRow.querySelector(".unread-badge");
        const toggle = unreadRow.querySelector(".chat-row-more");
        const before = center(badge);
        toggle.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          }),
        );
        await until(() => document.activeElement === menuAction("Pin Chat"));
        await until(
          () =>
            Math.abs(
              before - center(badge) - toggle.getBoundingClientRect().width,
            ) < 1,
        );
        const popup = document.querySelector(".chat-action-menu");
        check(
          toggle.getAttribute("aria-expanded") === "true" &&
            Math.abs(center(toggle) - before) < 1 &&
            getComputedStyle(toggle).backgroundColor === "rgba(0, 0, 0, 0)" &&
            getComputedStyle(toggle.querySelector("svg")).stroke ===
              getComputedStyle(button("gamma")).color,
          "the chevron leaves room for the badge and uses theme ink on a transparent button",
        );
        check(
          getComputedStyle(popup).animationName ===
            (matchMedia("(prefers-reduced-motion: no-preference)").matches
              ? "chat-action-menu-in"
              : "none"),
          "the desktop menu animates only when motion is enabled",
        );
        document.activeElement.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
        await until(() => !menuAction("Pin Chat"));
        check(
          document.activeElement === toggle,
          "Escape restores focus to the chevron",
        );
        toggle.blur();
      }
      if (mobile) {
        const row = button("beta");
        touch(row, "pointerdown");
        touch(row, "pointermove", 100);
        await sleep(550);
        check(
          !menuAction("Pin Chat") &&
            getComputedStyle(row).backgroundColor === "rgba(0, 0, 0, 0)",
          "scroll-like movement cancels the long press",
        );
        await open("beta", "Pin Chat");
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        );
        await until(() => !menuAction("Pin Chat"));
        check(
          getComputedStyle(row).backgroundColor === "rgba(0, 0, 0, 0)",
          "an outside tap clears the mobile chat highlight",
        );
      }
      const pinBeta = await open("beta", "Pin Chat", true);
      check(
        !menuAction("Move up") && !menuAction("Move down"),
        "only pinned chats offer reordering",
      );
      pinBeta.click();
      await until(() => tests.querySelector(".pinned-chats-heading"));
      check(
        rows()[0] === findRow("beta"),
        "the pin moves the chat above real unread rows",
      );
      check(
        getComputedStyle(findRow("gamma"), "::before").blockSize === "1px" &&
          (!mobile ||
            getComputedStyle(findRow("beta").querySelector(".chat-row-details"))
              .borderBlockEndColor === "rgba(0, 0, 0, 0)"),
        "one thin divider separates pinned and regular chats",
      );
      check(
        findRow("gamma").querySelector(".unread-badge")?.textContent === "2",
        "existing numeric unread badges retain their count",
      );
      (await open("alpha", "Pin Chat")).click();
      await until(() => rows()[1] === findRow("alpha"));
      const alphaActions = findRow("alpha").querySelector(".chat-row-more");
      if (alphaActions) {
        alphaActions.focus();
        alphaActions.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        );
        await until(
          () => document.activeElement === menuAction("Remove from pinned"),
        );
      } else {
        await open("alpha", "Move up");
      }
      check(
        !menuAction("Move up").disabled && menuAction("Move down").disabled,
        "the last pin can only move up",
      );
      menuAction("Move up").click();
      await until(() => rows()[0] === findRow("alpha"));
      if (alphaActions)
        check(
          document.activeElement === alphaActions,
          "a keyboard move keeps focus on the moved chat's chevron",
        );
      render(null, tests);
      mount();
      await until(() => tests.querySelector(".pinned-chats-heading"));
      await sleep(100);
      check(
        rows()[0] === findRow("alpha"),
        "local reordering survives remount",
      );
      await open("alpha", "Move down");
      check(
        menuAction("Move up").disabled && !menuAction("Move down").disabled,
        "the first pin can only move down",
      );
      menuAction("Move down").click();
      await until(() => rows()[0] === findRow("beta"));
      (await open("alpha", "Remove from pinned")).click();
      await until(() => !findRow("alpha").hasAttribute("data-pinned"));
      (await open("beta", "Remove from pinned")).click();
      await until(() => !tests.querySelector(".pinned-chats-heading"));
      check(
        rows()[0] === findRow("gamma") &&
          getComputedStyle(findRow("gamma"), "::before").blockSize !== "1px",
        "unpinning restores latest-message order",
      );
      const betaActions = findRow("beta").querySelector(".chat-row-more");
      if (betaActions) {
        betaActions.focus();
        betaActions.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
        );
        await until(() => document.activeElement === menuAction("Pin Chat"));
      } else {
        await open("beta", "Pin Chat");
      }
      await until(() => socket?.onmessage);
      socket.onmessage({
        data: JSON.stringify({
          kind: "conversation",
          view: "beta",
          id: "beta",
          messages: [message(7)],
          unread: { count: 0, first: null, oldest: 7, through: 7, revision: 1 },
        }),
      });
      await until(() => rows()[0] === findRow("beta"));
      await until(
        () =>
          !menuAction("Pin Chat") &&
          !findRow("beta").hasAttribute("data-menu-open"),
        () => "live activity should dismiss the moved chat's menu",
      );
      if (betaActions) {
        check(
          document.activeElement === betaActions,
          "a live reorder returns keyboard focus to the moved chat's chevron",
        );
        betaActions.blur();
      }
      await open("beta", "Pin Chat");
      menuAction("Mark as unread").click();
      await until(() => findRow("beta").querySelector(".chat-unread-dot"));
      const dot = findRow("beta").querySelector(".chat-unread-dot");
      const numericBadge = findRow("gamma").querySelector(".unread-badge");
      await until(() => Math.abs(center(dot) - center(numericBadge)) < 1);
      check(
        !findRow("beta").querySelector(".unread-badge") &&
          getComputedStyle(dot).backgroundColor ===
            getComputedStyle(numericBadge).backgroundColor,
        "a manual unread mark uses the same accent as the numbered badge",
      );
      applyAppearance("custom", false, { base: "#fff", accent: "#f7f7f7" });
      try {
        check(
          getComputedStyle(dot).backgroundColor !== "rgb(247, 247, 247)" &&
            getComputedStyle(dot).backgroundColor ===
              getComputedStyle(numericBadge).backgroundColor,
          "a custom accent that blends into the sidebar is adjusted for both unread badges",
        );
      } finally {
        applyAppearance("light", false, defaultSeeds);
      }
      if (mobile && startTransition) {
        document.startViewTransition = function (options) {
          chatTransition = startTransition.call(this, options);
          return chatTransition;
        };
      }
      button("beta").click();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "beta",
      );
      await until(() => !findRow("beta")?.querySelector(".chat-unread-dot"));
      await chatTransition?.finished;
      render(null, tests);
      history.replaceState(null, "", location.pathname + location.search);
      mount({
        ...state,
        rooms: [
          ...state.rooms,
          ...Array.from({ length: 30 }, (_, index) => ({
            ...state.rooms[0],
            id: `overflow-${index}`,
            name: `overflow-${index}`,
          })),
        ],
      });
      await until(() => findRow("overflow-29"));
      const viewport = tests.querySelector(".sidebar .navigation");
      viewport.scrollTop = 100;
      check(
        viewport.scrollTop > 0 &&
          !viewport.hasAttribute("data-short-chat-list"),
        "a longer chat list keeps its native scrolling",
      );
      if (!mobile) {
        viewport.scrollTop = 0;
        await sleep(50);
        await until(() => socket?.onmessage);
        (await open("gamma", "Mark as read", true)).click();
        await until(() => !findRow("gamma").querySelector(".unread-badge"));
        await until(() => !menuAction("Mark as read"));
        await open("beta", "Mark as unread");
        check(
          menuAction("Mark as read").disabled,
          "a read chat disables Mark as read",
        );
        menuAction("Mark as unread").click();
        await until(() => findRow("beta").querySelector(".chat-unread-dot"));
        await until(() => !menuAction("Mark as unread"));
        (await open("beta", "Mark as read")).click();
        await until(() => !findRow("beta").querySelector(".chat-unread-dot"));
        check(
          JSON.stringify(reads) === JSON.stringify([["gamma", 6]]) &&
            !location.hash,
          "desktop Mark as read acknowledges unread messages or clears a manual mark without opening either chat",
        );
      }
    } finally {
      if (mobile && startTransition) delete document.startViewTransition;
      render(null, tests);
      window.WebSocket = Socket;
      api.read = read;
      history.replaceState(null, "", url);
      localStorage.removeItem(storageKey);
      if (sidebar === null) localStorage.removeItem("commonroom-sidebar-open");
      else localStorage.setItem("commonroom-sidebar-open", sidebar);
    }
  });

  await test("mobile chat swipes and menus update unread state", async () => {
    if (!matchMedia(mobileLayout).matches) return;
    const { serverBaseUrl } = await import("../../src/api/server.ts");
    const Socket = window.WebSocket;
    const read = api.read;
    const url = location.href;
    const account = "chat-row-swipe-fixture";
    const storageKey = `commonroom-chat-list:${JSON.stringify([serverBaseUrl(), account])}`;
    let socket;
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        socket = this;
      }
      close() {
        this.readyState = 3;
      }
    };
    history.replaceState(null, "", location.pathname + location.search);
    let unread = Object.fromEntries(
      ["beta", "gamma"].map((name) => [
        name,
        { count: 2, first: 5, through: 6, oldest: 1, revision: 1 },
      ]),
    );
    const reads = [];
    let readGate;
    api.read = async (view, through) => {
      reads.push([view, through]);
      if (readGate) await readGate.promise;
      unread = {
        ...unread,
        [view]: { ...unread[view], count: 0, first: null },
      };
      socket.onmessage({ data: JSON.stringify({ kind: "read", unread }) });
      return { ok: true };
    };
    const row = (name) =>
      [...tests.querySelectorAll(".chat-list-row")].find(
        (element) =>
          element.querySelector(".chat-row-name")?.textContent === name,
      );
    const badge = (name) => row(name)?.querySelector(".unread-badge");
    const dot = (name) => row(name)?.querySelector(".chat-unread-dot");
    const reorderOffsets = new Map();
    const reorder = new MutationObserver(() => {
      const rows = [...tests.querySelectorAll(".chat-list-row")];
      const order = rows
        .map((element) => element.querySelector(".chat-row-name").textContent)
        .join(",");
      reorderOffsets.set(
        order,
        rows.map(
          (element) => element.querySelector(".chat-swipe-track").scrollLeft,
        ),
      );
    });
    const menuAction = (label) =>
      [...document.querySelectorAll(".message-action-items button")].find(
        (item) => item.textContent.trim() === label,
      );
    const restingOffset = 88;
    const touch = (element, type, x, y = 100, otherTarget) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point =
        x === undefined ? [] : [{ clientX: x, clientY: y, target: element }];
      const ending = type === "touchend" || type === "touchcancel";
      Object.defineProperties(event, {
        touches: {
          value: [
            ...(ending ? [] : point),
            ...(otherTarget ? [{ target: otherTarget }] : []),
          ],
        },
        changedTouches: { value: point },
      });
      return element.dispatchEvent(event);
    };
    const swipe = async (
      name,
      delta,
      ready,
      { end = "touchend", interruptReturn = false, releaseDelta = delta } = {},
    ) => {
      const track = row(name).querySelector(".chat-swipe-track");
      const offset =
        restingOffset -
        Math.max(-restingOffset, Math.min(restingOffset, delta));
      const action = delta > 0 ? "read" : "unread";
      const shape = track.querySelector(
        `[data-action="${action}"] .chat-action-shape`,
      );
      check(
        track.scrollLeft === restingOffset &&
          !track.hasAttribute("data-chat-swipe-settling") &&
          getComputedStyle(shape).fill === "none",
        "the scroll track rests on the chat and its action starts outlined",
      );
      const bounds = track.getBoundingClientRect();
      const startX = (bounds.left + bounds.right) / 2;
      touch(track, "touchstart", startX);
      touch(track, "touchmove", startX + delta);
      check(
        track.scrollLeft === offset &&
          track.hasAttribute("data-chat-swipe-ready") === ready &&
          (getComputedStyle(shape).fill === getComputedStyle(shape).color) ===
            ready,
        `the ${action} icon fills only when the action can commit on release (offset ${track.scrollLeft}, available ${track.dataset.chatSwipe}, ready ${track.dataset.chatSwipeReady}, fill ${getComputedStyle(shape).fill})`,
      );
      const beforeRelease = reads.length;
      const previousBadge = badge(name);
      const previousDot = dot(name);
      touch(track, end, startX + releaseDelta);
      check(
        reads.length === beforeRelease &&
          track.hasAttribute("data-chat-swipe-settling") &&
          badge(name) === previousBadge &&
          dot(name) === previousDot &&
          track.scrollLeft === offset,
        "releasing a swipe starts the return before mutating the chat",
      );
      track.querySelector(".room-link").dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        }),
      );
      check(!location.hash, "a swipe does not open the conversation");
      if (interruptReturn) {
        touch(track, "touchstart", startX);
        touch(track, "touchmove", startX + delta);
        const pausedOffset = track.scrollLeft;
        await sleep(550);
        check(
          reads.length === beforeRelease && track.scrollLeft === pausedOffset,
          "a second touch can interrupt the return without applying an action",
        );
        touch(track, "touchend", undefined, 100, row("alpha"));
      }
      await until(
        () =>
          track.scrollLeft === restingOffset &&
          !track.hasAttribute("data-chat-swipe-settling"),
      );
    };
    const selectRead = async (name) => {
      await sleep(150);
      const button = row(name).querySelector(".room-link");
      const press = (type) =>
        button.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerType: "touch",
            pointerId: 21,
            isPrimary: true,
            clientX: 45,
            clientY: 70,
          }),
        );
      press("pointerdown");
      await until(() => menuAction("Mark as read"));
      press("pointerup");
      check(
        !menuAction("Mark as read").disabled &&
          menuAction("Mark as unread").disabled,
        "the long-press menu offers read and disables redundant unread",
      );
      menuAction("Mark as read").click();
      await until(() => !menuAction("Mark as read"));
    };
    try {
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: {
            ...empty,
            account_access: { ...empty.account_access, id: account },
            rooms: ["alpha", "beta", "gamma"].map((name) => ({
              id: name,
              name,
              owner: "alice",
              permissions: ["w:message.create"],
              commands: [],
              members: ["alice"],
              messages: [],
            })),
            unread,
          },
          onLogout() {},
          appearance: {
            theme: "light",
            setTheme() {},
            seeds: defaultSeeds,
            setSeeds() {},
          },
        }),
        tests,
      );
      await until(() => socket?.onmessage && row("beta"));
      reorder.observe(tests.querySelector(".conversation-list"), {
        childList: true,
      });
      await swipe("alpha", 55, false);
      await swipe("beta", -96, false);
      await swipe("beta", 67, false);
      await swipe("beta", 86, true, { releaseDelta: 60 });
      check(
        reads.length === 0 && badge("beta")?.textContent === "2",
        "an unavailable action or release under the threshold leaves the unread count intact",
      );
      const betaTrack = row("beta").querySelector(".chat-swipe-track");
      const betaBounds = betaTrack.getBoundingClientRect();
      const centerX = (betaBounds.left + betaBounds.right) / 2;
      const staysCentered = () =>
        betaTrack.scrollLeft === restingOffset &&
        !betaTrack.hasAttribute("data-chat-swipe-settling") &&
        !betaTrack.hasAttribute("data-chat-swipe-dragging") &&
        !betaTrack.hasAttribute("data-chat-swipe-ready");
      for (const [x, dx, dy] of [
        [8, 70, 0],
        [centerX, 15, -45],
        [centerX, 25, 45],
      ]) {
        touch(betaTrack, "touchstart", x);
        check(
          touch(betaTrack, "touchmove", x + dx, 100 + dy) &&
            touch(betaTrack, "touchmove", x + 70) &&
            staysCentered(),
          "browser-edge and vertical gestures leave native scrolling available and never reveal an action",
        );
        touch(betaTrack, "touchend");
      }
      touch(betaTrack, "touchstart", centerX);
      check(
        touch(betaTrack, "touchmove", centerX + 3, 83) &&
          touch(betaTrack, "touchmove", centerX + 19, 94) &&
          touch(betaTrack, "touchmove", centerX + 36, 67) &&
          staysCentered(),
        "small movement and ambiguous diagonals leave the row still",
      );
      check(
        !touch(betaTrack, "touchmove", centerX + 56, 83) &&
          !touch(betaTrack, "touchmove", centerX + 56, 20) &&
          betaTrack.scrollLeft === restingOffset - 56,
        "an upward start can still become a horizontal drag and stay locked",
      );
      touch(betaTrack, "touchcancel", centerX + 56, 20);
      await until(staysCentered);
      touch(betaTrack, "touchstart", centerX);
      touch(betaTrack, "touchmove", centerX + 55);
      touch(betaTrack, "touchmove", centerX + 60, 100, row("alpha"));
      check(
        staysCentered(),
        "a second finger on another row clears the action",
      );
      touch(betaTrack, "touchend", centerX + 60);
      check(
        reads.length === 0 && badge("beta")?.textContent === "2",
        "rejected gestures never acknowledge messages",
      );
      await swipe("beta", 68, true, { end: "touchcancel" });
      check(
        reads.length === 0,
        "cancelling the gesture cannot acknowledge messages",
      );
      await swipe("beta", 60, false, {
        releaseDelta: 86,
        interruptReturn: true,
      });
      await until(() => !badge("beta"));
      check(
        JSON.stringify(reads) === JSON.stringify([["beta", 6]]),
        "crossing the read threshold on release acknowledges the chat without opening it",
      );
      await swipe("beta", -60, false, { releaseDelta: -86 });
      await until(() => dot("beta"));
      check(
        reorderOffsets.size === 0,
        "marking a chat read and then unread leaves its position unchanged",
      );
      await selectRead("beta");
      await until(() => !dot("beta"));
      readGate = deferred();
      await selectRead("gamma");
      await selectRead("gamma");
      check(
        reads.filter(([view]) => view === "gamma").length === 1 &&
          !tests.querySelector(".sidebar p[role=status]").textContent,
        "repeating a pending read shares the request and waits to report success",
      );
      readGate.resolve();
      await until(() => !badge("gamma"));
      const track = row("beta").querySelector(".chat-swipe-track");
      track.scrollLeft = 0;
      track.dispatchEvent(new Event("scroll"));
      await until(
        () =>
          track.scrollLeft === restingOffset &&
          !track.hasAttribute("data-chat-swipe-settling"),
      );
      check(
        JSON.stringify(reads) ===
          JSON.stringify([
            ["beta", 6],
            ["gamma", 6],
          ]) && !location.hash,
        "the long-press action clears a manual mark or acknowledges real unread messages",
      );
      const append = (view, from, sequence, count) => {
        socket.onmessage({
          data: JSON.stringify({
            kind: "conversation",
            view,
            id: view,
            messages: [{ ...message(sequence), from }],
            unread: {
              count,
              first: count ? sequence : null,
              through: sequence,
              oldest: sequence,
              revision: 2,
            },
          }),
        });
      };
      append("alpha", "bob", 7, 1);
      await until(() => reorderOffsets.get("alpha,beta,gamma"));
      append("gamma", "alice", 8, 0);
      await until(() => reorderOffsets.get("gamma,alpha,beta"));
      check(
        ["alpha,beta,gamma", "gamma,alpha,beta"].every((order) =>
          reorderOffsets.get(order).every((offset) => offset === restingOffset),
        ),
        "incoming and own messages move the chat to the top with centered swipe tracks",
      );
    } finally {
      reorder.disconnect();
      render(null, tests);
      window.WebSocket = Socket;
      api.read = read;
      history.replaceState(null, "", url);
      localStorage.removeItem(storageKey);
    }
  });
}

export async function conversationNavigationRegressions() {
  await test("conversation info follows history and saves the selected scope", async () => {
    const url = location.href;
    const loadImage = httpImageCache.load;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    const avatarImage = new Blob(
      ['<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>'],
      { type: "image/svg+xml" },
    );
    httpImageCache.load = async () => URL.createObjectURL(avatarImage);
    const sidebarWidthKey = "commonroom-sidebar-width";
    const savedSidebarWidth = localStorage.getItem(sidebarWidthKey);
    localStorage.removeItem(sidebarWidthKey);
    const Socket = window.WebSocket;
    let socket;
    const frames = [];
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        socket = this;
        queueMicrotask(() => this.receive(snapshot));
      }
      send(raw) {
        frames.push(JSON.parse(raw));
      }
      receive(frame) {
        this.onmessage({ data: JSON.stringify(frame) });
      }
      close() {
        this.readyState = 3;
      }
    };
    const roomId = "dfb14565-9e2d-4ab1-9986-bc4579716850";
    const dmId = "afc83bb5-269e-4889-9b34-82eeac7128ae";
    const state = {
      ...empty,
      preferences: {
        notification_default_replies: "true",
        name_colors: "true",
      },
      online: ["bob"],
      users: ["alice", "bob", "sam", "tess"],
      groups: ["admin"],
      private_permissions: ["w:message.create"],
      display_names: { alice: "Alice everywhere", bob: "Bobby" },
      colors: { alice: "violet" },
      private_peers: ["bob"],
      private_access: {
        "@direct:bob": { id: dmId, permissions: [], commands: [] },
      },
      rooms: [
        {
          id: roomId,
          name: "alpha",
          owner: "alice",
          can_add_members: true,
          can_kick_members: true,
          can_rename_room: true,
          can_leave_room: false,
          can_delete_room: true,
          can_clean_history: true,
          display_names: { bob: "Room Bob" },
          permissions: [
            "r:member.list",
            "x:member.add",
            "x:member.remove",
            "x:room.rename",
            "x:history.clean",
            "w:account.color.own",
            "w:account.displayname.own",
          ],
          commands: [
            {
              name: "/clean",
              usage: "/clean age scope",
              description: "Clear history",
              section: "rooms",
              admin: false,
              console: false,
            },
          ],
          members: ["bob", "alice"],
          messages: [
            { ...message(1), from: "sam", text: "Open my contact info" },
          ],
          is_member: true,
        },
      ],
    };
    let snapshot = state;
    const patches = [];
    const pinPatches = [];
    let preferenceRevision = 0;
    let nextNotificationWrite;
    let values = state.preferences;
    const save = async (patch, initialize) => {
      if (!initialize) {
        if (Object.keys(patch).every((key) => key.startsWith("pinned.")))
          pinPatches.push(patch);
        else patches.push(patch);
      }
      const pending = nextNotificationWrite;
      nextNotificationWrite = undefined;
      if (pending) await pending;
      values = Object.fromEntries(
        Object.entries(
          initialize ? { ...patch, ...values } : { ...values, ...patch },
        ).filter(([, value]) => value !== null),
      );
      return {
        values,
        sync: { instance: "info", revision: ++preferenceRevision },
      };
    };
    await connectPreferences("conversation-info-fixture", save);
    api.preferences = save;
    const originalPinContact = api.pinContact;
    api.pinContact = async (peer) => {
      check(peer === "alice", "contact pin targets your own account");
      const selfId = "a52ccfb9-0459-4638-858f-7c316b3ee819";
      const result = await save({ [`pinned.${selfId}`]: "1" }, false);
      snapshot = {
        ...state,
        preferences: result.values,
        private_peers: ["bob", "alice"],
        private_access: {
          ...state.private_access,
          "@direct:alice": { id: selfId, permissions: [], commands: [] },
        },
      };
      socket.receive(snapshot);
      return result;
    };
    const originalPreviewCleanup = api.previewRoomCleanup;
    const originalClearHistory = api.clearRoomHistory;
    const cleanupPreviews = [];
    const cleanups = [];
    let cleanupError;
    api.previewRoomCleanup = async (id, age) => {
      cleanupPreviews.push({ id, age });
      return {
        preview: `preview-${cleanupPreviews.length}`,
        cutoff: age === "-1" ? null : 1700000000,
        messages: 3,
        attachments: 1,
      };
    };
    api.clearRoomHistory = async (id, preview) => {
      cleanups.push({ id, preview });
      if (cleanupError) {
        const error = cleanupError;
        cleanupError = undefined;
        throw error;
      }
      return { ok: true };
    };
    const originalUpdateRoom = api.updateRoom;
    const roomUpdates = [];
    api.updateRoom = async (id, update) => {
      roomUpdates.push({ id, ...update });
      return { ok: true };
    };
    const originalSetDisplayName = api.setDisplayName;
    const originalColor = api.color;
    const originalMedia = api.attachmentShares;
    const mediaViews = [];
    api.attachmentShares = async (view, _after, _signal, kind) => {
      mediaViews.push([view, kind]);
      return {
        items:
          view === "alpha" && kind === "media"
            ? [
                {
                  media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106178",
                  filename: "Room recording.mp3",
                  sender: "bob",
                  content_type: "audio/mpeg",
                  size: 924,
                  message_sequence: 25,
                  sent_at: 1784000000,
                  expires_at: null,
                },
              ]
            : [],
        next_cursor: null,
      };
    };
    const displayNames = [];
    const nameColors = [];
    api.setDisplayName = async (name, room) => {
      displayNames.push([name, room]);
      return { ok: true };
    };
    api.color = async (color, room) => {
      nameColors.push([color, room]);
      return { ok: true };
    };
    const pane = () => tests.querySelector(".conversation-info");
    const trigger = () => tests.querySelector(".conversation-info-trigger");
    const replies = () =>
      pane().querySelector("#conversation-notification_default_replies");
    const row = (label) =>
      [...pane().querySelectorAll(".conversation-settings-row")].find(
        (button) => button.textContent.trim() === label,
      );
    const overview = () =>
      pane()?.querySelector("h1")?.textContent === "Group Info";
    const contactInfo = () =>
      pane()?.querySelector("h1")?.textContent === "Contact info";
    const memberContact = (name) =>
      pane().querySelector(
        `.conversation-member-contact[data-contact="${name}"]`,
      );
    const exitDialog = () =>
      pane().querySelector("dialog.conversation-exit-confirmation");

    const mount = () =>
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: snapshot,
          onLogout() {},
          appearance: {
            theme: "light",
            setTheme() {},
            seeds: defaultSeeds,
            setSeeds() {},
          },
        }),
        tests,
      );
    try {
      history.replaceState(null, "", "#room=alpha&tab=files");
      mount();
      const composer = tests.querySelector(".composer textarea");
      const navigationToggle = tests.querySelector(".navigation-toggle");
      const resizeHandle = tests.querySelector(".sidebar-resizer");
      if (!navigationToggle)
        check(!resizeHandle, "the mobile list has no resize handle");
      const shell = tests.querySelector(".chat-shell");
      if (navigationToggle) shell.style.inlineSize = "760px";
      const centerY = (element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.top + bounds.height / 2;
      };
      const chatHeaderCenter = centerY(
        tests.querySelector(".chat-header .room-title"),
      );
      const onHeaderCenter = (element) =>
        Math.abs(centerY(element) - chatHeaderCenter) < 0.1;
      if (navigationToggle)
        check(
          onHeaderCenter(navigationToggle),
          "the navigation toggle shares the chat header center line",
        );
      const originalChatRoute = location.hash;
      const avatarTrigger = tests.querySelector(".message-avatar-trigger");
      check(
        !avatarTrigger?.checkVisibility(),
        "a message author without an avatar has no visible avatar trigger",
      );
      await until(() => socket);
      socket.receive({
        kind: "avatar",
        username: "sam",
        url: "/api/avatars/b9ec960f-db81-4442-9cab-b09e96b43539/file",
      });
      for (const selector of [
        ".message-avatar-trigger",
        ".message-author .contact-info-trigger",
      ]) {
        await until(() => tests.querySelector(selector)?.checkVisibility());
        const contactTrigger = tests.querySelector(selector);
        contactTrigger.focus();
        contactTrigger.click();
        await until(contactInfo);
        check(
          pane().querySelector("h2")?.textContent === "sam" &&
            new URLSearchParams(location.hash.slice(1)).get("room") ===
              "alpha" &&
            !pane().querySelector('[aria-label="Back to Group Info"]'),
          "the message author opens Contact Info directly from the current chat",
        );
        window.history.back();
        await until(() => !pane() && document.activeElement === contactTrigger);
        check(
          location.hash === originalChatRoute,
          "Back restores the source conversation",
        );
      }
      composer.value = "/";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => tests.querySelector(".command-hints"));
      const suggestions = tests.querySelector(".command-hints");
      trigger().click();
      await until(
        () => pane() && document.activeElement === pane().querySelector("h1"),
      );
      const infoClose = pane().querySelector(
        'button[aria-label="Close Group Info"]',
      );
      check(
        onHeaderCenter(infoClose) &&
          onHeaderCenter(pane().querySelector("h1")) &&
          (!navigationToggle || onHeaderCenter(navigationToggle)),
        `opening Group Info keeps the controls on the chat header center line (${chatHeaderCenter}, ${centerY(infoClose)}, ${centerY(pane().querySelector("h1"))}, ${navigationToggle ? centerY(navigationToggle) : "mobile"})`,
      );
      check(
        tests.querySelector("main.conversation").inert,
        "covered chat is inert",
      );
      check(
        getComputedStyle(suggestions).visibility === "hidden",
        "full-page Info hides the chat suggestions with the composer",
      );
      if (navigationToggle) {
        const chat = tests.querySelector("main.conversation");
        const column = pane().closest(".conversation-pane");
        const open = navigationToggle.getAttribute("aria-expanded") === "true";
        const initialWidth = pane().getBoundingClientRect().width;
        const targetWidth = initialWidth + (open ? 280 : -280);
        navigationToggle.click();
        if (matchMedia("(prefers-reduced-motion: no-preference)").matches)
          await until(() => {
            const width = pane().getBoundingClientRect().width;
            return (
              Math.abs(width - initialWidth) > 2 &&
              Math.abs(width - targetWidth) > 2 &&
              Math.abs(width - column.getBoundingClientRect().width) < 1
            );
          }, "the visible info pane follows the sidebar width animation");
        await until(
          () =>
            Math.abs(pane().getBoundingClientRect().width - targetWidth) < 1,
        );
        check(
          getComputedStyle(chat).visibility === "hidden",
          "the chat cannot show through Info",
        );
        navigationToggle.click();
        await until(
          () =>
            Math.abs(pane().getBoundingClientRect().width - initialWidth) < 1,
        );
      }
      check(
        pane().textContent.includes("Group · 2 members") &&
          pane().textContent.includes("Owner"),
        "room details come from the snapshot",
      );
      check(
        pane().querySelector(".conversation-info-group h3").textContent ===
          "Members" &&
          pane().querySelector(".conversation-info-members strong")
            .textContent === "You" &&
          [
            ...pane().querySelectorAll(
              ".conversation-info-members li:first-child .conversation-member-tag",
            ),
          ]
            .map((tag) => tag.textContent)
            .join(",") === "Member,Owner,Admin",
        "Members comes first and stacks roles on the current user",
      );
      const roomPadding = parseFloat(
        getComputedStyle(pane().querySelector(".conversation-info-hero"))
          .paddingBlockStart,
      );
      await until(() => mediaViews.length === 1);
      const mediaSection = row("Media and Docs").closest("section");
      check(
        mediaSection.querySelector("h3").textContent === "Medias" &&
          mediaSection.previousElementSibling.querySelector("h3")
            .textContent === "Members" &&
          mediaSection.nextElementSibling.querySelector("h3").textContent ===
            "Settings",
        "Medias sits between Members and Settings",
      );
      const recentFile = () =>
        mediaSection.querySelector(".conversation-media-strip button");
      await until(recentFile);
      const reopenSidebar =
        navigationToggle?.getAttribute("aria-expanded") === "false";
      if (reopenSidebar) {
        navigationToggle.click();
        await until(
          () => navigationToggle.getAttribute("aria-expanded") === "true",
        );
      }
      recentFile().click();
      const viewer = () => pane()?.querySelector(".conversation-media-viewer");
      await until(() => viewer()?.open);
      check(
        viewer().querySelector("strong").textContent === "Room Bob",
        "the recent tile opens the viewer with the room display name",
      );
      if (navigationToggle) {
        const jump = viewer().querySelector('[aria-label="Go to message"]');
        jump.focus();
        for (let count = 0; count < 2; count++) {
          jump.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Escape",
              bubbles: true,
              cancelable: true,
            }),
          );
          await new Promise(requestAnimationFrame);
        }
        check(
          navigationToggle.getAttribute("aria-expanded") === "true",
          "Escape in the modal leaves the sidebar open",
        );
      }
      const closePreview = viewer().querySelector(
        '[aria-label="Close media preview"]',
      );
      const mobileClose = matchMedia(
        "(max-width: 700px), (hover: none) and (pointer: coarse)",
      ).matches;
      check(
        closePreview.checkVisibility() &&
          closePreview
            .closest(".conversation-media-hint")
            .previousElementSibling.querySelector('[aria-label^="Download "]'),
        "Info previews show a close cross immediately after Download",
      );
      if (mobileClose) {
        closePreview.focus();
        check(
          getComputedStyle(closePreview).outlineStyle === "none",
          "the media preview cross has no focus outline",
        );
        closePreview.click();
      } else dismissDialogBackdrop(viewer());
      await until(() => !viewer());
      if (reopenSidebar) {
        navigationToggle.click();
        await until(
          () => navigationToggle.getAttribute("aria-expanded") === "false",
        );
      }
      row("Media and Docs").click();
      await until(() =>
        pane().querySelector(".conversation-media-grid button"),
      );
      check(
        JSON.stringify(mediaViews) === JSON.stringify([["alpha", "media"]]),
        "the preview and gallery share one room media request",
      );
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(overview);
      check(
        document.activeElement === row("Media and Docs"),
        "Back restores the Media and Docs button",
      );
      if (navigationToggle) {
        const sidebarWasOpen =
          navigationToggle.getAttribute("aria-expanded") === "true";
        if (!sidebarWasOpen) navigationToggle.click();
        shell.style.removeProperty("inline-size");
        const backdrop = () =>
          tests.querySelector(".conversation-info-backdrop");
        const panelShell = () => tests.querySelector(".conversation-panel");
        const motion = matchMedia("(prefers-reduced-motion: no-preference)");
        const desktopPanel = () => {
          if (!pane() || getComputedStyle(backdrop()).display === "none")
            return false;
          const panel = pane().getBoundingClientRect();
          const chat = pane()
            .closest(".conversation-pane")
            .getBoundingClientRect();
          const sidebar = tests
            .querySelector(".sidebar")
            ?.getBoundingClientRect();
          return (
            sidebar &&
            Math.abs(sidebar.right - chat.left) < 2 &&
            Math.abs(panel.right - chat.right) < 1 &&
            Math.abs(panel.width - Math.min(760, chat.width - 360)) < 1 &&
            panel.left - chat.left >= 359
          );
        };
        await until(
          desktopPanel,
          "Info leaves the sidebar and part of the chat visible",
        );
        shell.style.inlineSize = "1140px";
        await until(desktopPanel);
        const sidebar = tests.querySelector(".sidebar");
        const bounds = (element) => element.getBoundingClientRect();
        const widthIs = (width) =>
          bounds(sidebar).width === width &&
          Math.abs(
            bounds(sidebar).right -
              bounds(pane().closest(".conversation-pane")).left,
          ) < 1;
        const key = (key) =>
          resizeHandle.dispatchEvent(
            new KeyboardEvent("keydown", { key, bubbles: true }),
          );
        key("Home");
        await until(() => widthIs(240) && desktopPanel());
        const x = bounds(sidebar).right;
        const edgeAt = (fraction) =>
          bounds(shell).top + bounds(shell).height * fraction;
        const y = edgeAt(0.4);
        const grip = resizeHandle.querySelector(".sidebar-resizer-grip");
        check(
          document.elementFromPoint(x, y) === resizeHandle &&
            document.elementFromPoint(x, edgeAt(0.6)) === resizeHandle &&
            document.elementFromPoint(x, edgeAt(0.35)) !== resizeHandle &&
            document.elementFromPoint(x, edgeAt(0.65)) !== resizeHandle,
          "the middle quarter of the divider activates the handle",
        );
        check(grip.textContent === "→", "the minimum width allows widening");
        let captured;
        resizeHandle.setPointerCapture = (id) => (captured = id);
        const pointer = (type, clientX) =>
          resizeHandle.dispatchEvent(
            new PointerEvent(type, { pointerId: 7, clientX, clientY: y }),
          );
        pointer("pointerdown", x);
        pointer("pointermove", x + 120);
        await until(
          () =>
            widthIs(360) &&
            Math.abs(
              bounds(navigationToggle).left - (bounds(sidebar).right - 56),
            ) < 1 &&
            getComputedStyle(backdrop()).display === "none" &&
            bounds(pane()).width ===
              bounds(pane().closest(".conversation-pane")).width,
          () =>
            "dragging reflows the sidebar, toggle, and full-page Info together",
        );
        pointer("pointerup", x + 120);
        check(
          captured === 7 &&
            localStorage.getItem(sidebarWidthKey) === "360" &&
            grip.textContent === "↔",
          "the handle captures the pointer and saves the finished width",
        );
        key("End");
        await until(() => widthIs(480));
        shell.style.inlineSize = "760px";
        await until(
          () =>
            widthIs(400) &&
            bounds(pane().closest(".conversation-pane")).width === 360 &&
            resizeHandle.getAttribute("aria-valuemax") === "400" &&
            grip.textContent === "←",
          () => "a smaller desktop keeps 360px available to chat",
        );
        shell.style.inlineSize = "1440px";
        await until(() => widthIs(480));
        key("Home");
        await until(() => widthIs(240));
        const resetX = bounds(sidebar).right;
        pointer("pointerdown", resetX);
        pointer("pointerup", resetX + 40);
        await until(
          () => widthIs(280) && desktopPanel() && bounds(pane()).width === 760,
          "Info reaches its maximum width when there is room",
        );
        shell.style.removeProperty("inline-size");
        await until(desktopPanel);
        const chat = tests.querySelector("main.conversation");
        check(
          chat.inert && getComputedStyle(chat).visibility === "visible",
          "the wide backdrop dims visible chat",
        );
        const hintBounds = suggestions.getBoundingClientRect();
        const infoBounds = pane().getBoundingClientRect();
        const hintY = hintBounds.top + 16;
        check(
          getComputedStyle(suggestions).visibility === "visible" &&
            hintBounds.left + 12 < infoBounds.left &&
            infoBounds.left + 12 < hintBounds.right,
          "the open suggestions span both the chat backdrop and the Info panel",
        );
        // Hit-test paint order without inertness masking a mislayered widget.
        chat.inert = false;
        try {
          check(
            document.elementFromPoint(hintBounds.left + 12, hintY) ===
              backdrop() &&
              pane().contains(
                document.elementFromPoint(infoBounds.left + 12, hintY),
              ),
            "Info and its dimming backdrop paint above the command suggestions",
          );
        } finally {
          chat.inert = true;
        }
        const dimmed = backdrop().getBoundingClientRect();
        const left = dimmed.left + 30;
        const top = dimmed.top + 180;
        check(
          document.elementFromPoint(left, top) === backdrop(),
          "the visible chat area is dismissible",
        );
        check(
          tests
            .querySelector(".sidebar")
            .contains(document.elementFromPoint(30, top)),
          "the sidebar stays above the page backdrop",
        );
        const history = chat.querySelector(".message-list");
        const spacer = document.createElement("div");
        spacer.style.height = `${history.clientHeight * 2}px`;
        history.append(spacer);
        history.scrollTop = 0;
        backdrop().dispatchEvent(new WheelEvent("wheel", { deltaY: 60 }));
        check(
          history.scrollTop === 60 && pane(),
          "the dimmed chat scrolls behind Info",
        );
        spacer.remove();
        row("Media and Docs").click();
        await until(() =>
          pane()
            ?.querySelector('button[aria-label="Close conversation info"]')
            ?.checkVisibility(),
        );
        backdrop().click();
        if (motion.matches) {
          check(
            panelShell()
              .getAnimations()
              .some(
                (animation) =>
                  animation.effect.getKeyframes().at(-1).transform ===
                  "translateX(100%)",
              ),
            "dismissal slides Info back out to the right",
          );
        }
        await until(() => !pane() && document.activeElement === trigger());
        check(
          !new URLSearchParams(location.hash.slice(1)).has("info"),
          "the backdrop takes a subpage directly back to chat",
        );
        check(
          composer.value === "/" && suggestions.checkVisibility(),
          "closing Info restores the visible command suggestions and draft",
        );
        suggestions.querySelector("button:enabled").click();
        await until(() => composer.value.length > 1);
        composer.value = "";
        composer.dispatchEvent(new Event("input", { bubbles: true }));
        const settings = tests.querySelector('button[aria-label="Settings"]');
        const entrance = (panel) =>
          panel
            .getAnimations()
            .find((animation) =>
              animation.effect
                .getKeyframes()
                .some((frame) => frame.transform === "translateX(100%)"),
            );
        trigger().click();
        await until(overview);
        const initialPanel = panelShell();
        const initialBackdrop = backdrop();
        if (motion.matches) {
          check(entrance(initialPanel), "wide Info slides in on open");
          check(
            initialBackdrop.getAnimations().length > 0,
            "the backdrop fades in on open",
          );
        }
        await Promise.all(
          [
            ...initialPanel.getAnimations(),
            ...initialBackdrop.getAnimations(),
          ].map((animation) => animation.finished),
        );
        settings.click();
        await until(() => pane()?.id === "user-profile" && desktopPanel());
        check(
          panelShell() === initialPanel &&
            backdrop() === initialBackdrop &&
            initialPanel.getAnimations().length === 0 &&
            initialBackdrop.getAnimations().length === 0,
          "switching to Settings reuses the panel and backdrop without replaying the entrance",
        );
        pane().querySelector('button[aria-label="Close profile"]').click();
        await until(() => !pane() && document.activeElement === settings);
        const params = new URLSearchParams(location.hash.slice(1));
        check(
          !params.has("info") && !params.has("profile"),
          "closing Settings after Info dismisses the entire side panel",
        );
        settings.click();
        await until(() => pane()?.id === "user-profile");
        if (motion.matches)
          check(entrance(panelShell()), "wide Settings slides in from chat");
        pane().querySelector('button[aria-label="Close profile"]').click();
        await until(() => !pane());
        shell.style.inlineSize = "760px";
        if (!sidebarWasOpen) navigationToggle.click();
        trigger().click();
        await until(overview);
      }
      memberContact("bob").click();
      await until(contactInfo);
      check(
        pane().querySelector("h2")?.textContent === "Bobby" &&
          pane().textContent.includes("@bob · Online") &&
          document.activeElement === pane().querySelector("h1"),
        "a member row opens Contact info with the global display name and focuses its heading",
      );
      const contactHero = pane().querySelector(".conversation-info-hero");
      check(
        parseFloat(getComputedStyle(contactHero).paddingBlockStart) ===
          roomPadding && roomPadding <= 28,
        "Group Info and Contact info share the compact top padding",
      );
      const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      let copied;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          async writeText(value) {
            copied = value;
          },
        },
      });
      try {
        const username = contactHero.querySelector(
          ".conversation-contact-username",
        );
        username.click();
        await until(
          () =>
            contactHero.querySelector('[role="status"]').textContent ===
            "Copied",
        );
        check(copied === "@bob", "the username button copies the @handle");
      } finally {
        if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
        else delete navigator.clipboard;
      }
      const message = contactHero.querySelector("button.conversation-message");
      const center = (element) => {
        const bounds = element.getBoundingClientRect();
        return bounds.left + bounds.width / 2;
      };
      check(
        message.textContent.trim() === "Message" &&
          Math.abs(center(message) - center(contactHero)) < 1 &&
          message
            .querySelector(".conversation-message-pill")
            .getBoundingClientRect().height <
            4 * parseFloat(getComputedStyle(document.documentElement).fontSize),
        "Contact info centers the compact Message button",
      );
      message.click();
      await until(
        () => !pane() && location.hash.includes("room=%40direct%3Abob"),
      );
      history.back();
      await until(
        contactInfo,
        () => `after Back from Message: ${location.hash}`,
      );
      row("Notifications").click();
      await until(replies);
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(contactInfo);
      pane().querySelector('button[aria-label="Back to Group Info"]').click();
      await until(overview);
      check(
        document.activeElement === memberContact("bob"),
        "Back to Group Info restores focus to the member row",
      );
      history.forward();
      await until(contactInfo);
      history.back();
      await until(overview);
      memberContact("alice").click();
      await until(contactInfo);
      check(
        pane().querySelector("h2")?.textContent === "Alice everywhere" &&
          !row("Notifications") &&
          row("Pin in chats"),
        "your own contact opens without requiring an existing direct chat",
      );
      row("Pin in chats").click();
      await until(
        () => row("Pin in chats")?.getAttribute("aria-pressed") === "true",
      );
      check(
        !frames.some(({ text }) => text && !text.startsWith("/")),
        "self pin sends no message",
      );
      history.back();
      await until(overview);
      const memberMenu = () =>
        document.querySelector('[aria-label="Member actions"]');
      const addMemberRow = () =>
        pane().querySelector(
          '.conversation-member-contact[aria-haspopup="dialog"]',
        );
      const openBobMenu = () =>
        memberContact("bob")
          .parentElement.querySelector(".chat-row-more")
          .click();
      check(
        addMemberRow(),
        "the server capability exposes Add member without any slash commands",
      );
      socket.receive({
        ...state,
        rooms: [
          {
            ...state.rooms[0],
            can_add_members: false,
            can_kick_members: false,
          },
        ],
      });
      await until(() => !addMemberRow());
      openBobMenu();
      await until(memberMenu);
      check(
        memberMenu().lastElementChild.textContent === "Message",
        "explicit server denials hide member actions despite the owner badge",
      );
      memberMenu().lastElementChild.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await until(() => !memberMenu());
      socket.receive({
        ...state,
        rooms: [{ ...state.rooms[0], owner: "sam" }],
      });
      await until(addMemberRow);
      openBobMenu();
      await until(memberMenu);
      const kick = memberMenu().lastElementChild;
      check(
        kick.textContent === "Kick" && kick.hasAttribute("data-destructive"),
        "a non-owner with the server capability has a destructive Kick action last",
      );
      kick.click();
      const managementDialog = () =>
        pane().querySelector(".conversation-management-dialog[open]");
      await until(managementDialog);
      check(
        managementDialog().textContent.includes("Kick @bob?"),
        "kick confirms the target",
      );
      managementDialog().querySelector('button[value="kick"]').click();
      await until(() =>
        roomUpdates.some(
          ({ id, action, username }) =>
            id === roomId && action === "kick" && username === "bob",
        ),
      );
      socket.receive(state);

      addMemberRow().click();
      await until(managementDialog);
      const candidates = [
        ...managementDialog().querySelectorAll('input[type="checkbox"]'),
      ];
      check(
        candidates
          .map(
            (input) => input.parentElement.querySelector("small").textContent,
          )
          .join() === "@sam,@tess",
        "picker only lists users outside the room",
      );
      for (const candidate of candidates) candidate.click();
      const addMembers = () =>
        managementDialog().querySelector('button[type="submit"]');
      await until(() => !addMembers().disabled);
      addMembers().click();
      for (const name of ["sam", "tess"]) {
        await until(() =>
          roomUpdates.some(
            ({ id, action, username }) =>
              id === roomId && action === "add" && username === name,
          ),
        );
      }
      await until(() => !managementDialog());

      const memberActions =
        memberContact("alice").parentElement.querySelector(".chat-row-more");
      memberActions.focus();
      memberActions.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      await until(() => memberMenu()?.contains(document.activeElement));
      check(
        memberMenu().querySelectorAll("button").length === 1 &&
          memberMenu().querySelector("button").textContent === "Message" &&
          overview(),
        "the chevron opens a Message-only menu while Group Info stays open",
      );
      memberMenu().querySelector("button").click();
      await until(
        () => !pane() && location.hash.includes("room=%40direct%3Aalice"),
      );
      composer.value = "A note to myself";
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      await until(
        () => !tests.querySelector(".composer .send-button").disabled,
      );
      tests.querySelector(".composer .send-button").click();
      const selfSend = () =>
        frames.find(
          ({ operation }) =>
            operation?.kind === "send" &&
            operation.recipient === "alice" &&
            operation.text === "A note to myself",
        );
      await until(selfSend);
      check(
        selfSend().room === "@direct:alice",
        "self-messaging uses the normal DM submission",
      );
      socket.receive({
        kind: "notice",
        id: selfSend().id,
        text: "Message sent.",
      });
      history.back();
      await until(pane);
      const pin = row("Pin in chats");
      const pinned = pin.getAttribute("aria-pressed") === "true";
      pin.click();
      await until(() => pin.getAttribute("aria-pressed") === String(!pinned));
      check(
        !!pin.querySelector(".picker-icon") === !pinned,
        "pin row displays a check when pinned",
      );
      pin.click();
      await until(() => pin.getAttribute("aria-pressed") === String(pinned));
      await flushPreferences();
      check(
        pinPatches.length > 0 &&
          (values[`pinned.${roomId}`] !== "false") === pinned,
        "Info pin changes save through account preferences",
      );
      row("Exit group").click();
      await until(() => exitDialog().open);
      check(
        exitDialog().textContent.includes("Transfer ownership") &&
          !exitDialog().querySelector('button[value="exit"]'),
        "owners must transfer ownership before exiting",
      );
      check(
        !exitDialog().querySelector("button"),
        "blocked exits dismiss without a Close button",
      );
      dismissDialogBackdrop(exitDialog());
      await until(() => !exitDialog().open);
      row("Appearance").click();
      await until(
        () => pane()?.querySelector("h1")?.textContent === "Appearance",
      );
      check(
        onHeaderCenter(
          pane().querySelector('button[aria-label="Reset to global defaults"]'),
        ),
        "the settings header action shares the same center line",
      );
      const button = (label) =>
        pane().querySelector(`button[aria-label="${label}"]:not([inert] *)`);
      const editName = () => button("Edit display name");
      const editColor = () => button("Edit name color");
      const colorPicker = () =>
        pane().querySelector(".name-color-picker:not([inert])");
      await until(editColor);
      check(
        editName().parentElement.textContent.includes("Alice everywhere") &&
          editColor().querySelector(".name-color-swatch").dataset.nameColor ===
            "violet" &&
          !colorPicker(),
        "the two Appearance rows show the effective name and color before editing",
      );
      const nameLabel = () =>
        pane().querySelector(
          ".conversation-appearance-name .conversation-appearance-label",
        );
      const originalNameLabel = nameLabel();
      const nameLabelTop = originalNameLabel.getBoundingClientRect().top;
      editColor().focus();
      check(
        getComputedStyle(editColor()).outlineStyle === "none",
        "the Name color control has no focus outline",
      );
      if (!matchMedia(mobileLayout).matches)
        check(
          editColor().matches(":focus-visible") &&
            getComputedStyle(
              editColor().querySelector(".conversation-appearance-action"),
            ).backgroundColor !== "rgba(0, 0, 0, 0)",
          "the Name color action visibly indicates keyboard focus",
        );
      editName().click();
      const nameField = () =>
        pane().querySelector('input[aria-label="Display name"]:not([inert] *)');
      await until(() => nameField() && document.activeElement === nameField());
      const nameInput = nameField();
      check(
        nameInput.value === "Alice everywhere",
        "the pen starts editing the displayed name",
      );
      check(
        nameLabel() === originalNameLabel &&
          nameLabel().getBoundingClientRect().top === nameLabelTop,
        "the Display name label stays in place as the editor opens",
      );
      const nameInputStyle = getComputedStyle(nameInput);
      check(
        nameInputStyle.borderTopWidth === "0px" &&
          nameInputStyle.outlineStyle === "none",
        "the focused display-name input has no border or outline",
      );
      nameInput.value = "Alice in Alpha";
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      nameInput.setSelectionRange(
        nameInput.value.length,
        nameInput.value.length,
      );
      button("Choose emoji").click();
      const nameEmoji = () =>
        pane().querySelector(".conversation-room-emoji .emoji-grid button");
      await until(nameEmoji);
      const newDisplayName = "Alice in Alpha" + nameEmoji().textContent;
      nameEmoji().click();
      await until(() => nameInput.value === newDisplayName);
      button("Save display name").click();
      await until(() => pane().textContent.includes("Display name saved."));
      check(
        displayNames[0]?.[0] === newDisplayName &&
          displayNames[0]?.[1] === roomId &&
          document.activeElement === editName(),
        "the check saves the display name in this room and restores focus",
      );

      editColor().click();
      await until(colorPicker);
      check(
        !!button("Save name color"),
        "the pen opens the color picker and becomes a check",
      );
      colorPicker().querySelector('button[aria-label="Teal"]').click();
      await until(
        () =>
          colorPicker()
            .querySelector('button[aria-label="Teal"]')
            .getAttribute("aria-pressed") === "true",
      );
      check(
        nameColors.length === 0,
        "choosing a swatch previews without saving",
      );
      const chosenSwatch = colorPicker().querySelector(
        'button[aria-pressed="true"]',
      );
      check(
        getComputedStyle(chosenSwatch).outlineStyle === "solid",
        "the selected swatch uses the original outline",
      );
      button("Save name color").click();
      await until(
        () => nameColors.length === 1 && editColor() && !colorPicker(),
      );
      const colorStatus = pane().querySelector(
        ".conversation-appearance-color small[role=status]",
      );
      check(
        nameColors[0]?.[0] === "teal" &&
          nameColors[0]?.[1] === roomId &&
          document.activeElement === editColor() &&
          colorStatus?.previousElementSibling?.textContent === "Name color" &&
          colorStatus.textContent === "Name color saved.",
        "saving restores focus and shows confirmation under the Name color label",
      );
      socket.receive({
        ...state,
        rooms: [
          {
            ...state.rooms[0],
            colors: { alice: "teal" },
            display_names: { alice: newDisplayName },
          },
        ],
      });
      await until(
        () =>
          editName().parentElement.textContent.includes(newDisplayName) &&
          editColor().querySelector(".name-color-swatch").dataset.nameColor ===
            "teal",
      );
      const resetAppearance = button("Reset to global defaults");
      const appearanceDialog = () => pane().querySelector("dialog[open]");
      resetAppearance.click();
      await until(appearanceDialog);
      appearanceDialog().querySelector('button[value="cancel"]').click();
      await until(() => !appearanceDialog());
      check(
        displayNames.length === 1 && nameColors.length === 1,
        "cancelling the Appearance reset leaves both room overrides intact",
      );
      resetAppearance.click();
      await until(appearanceDialog);
      appearanceDialog().querySelector('button[value="reset"]').click();
      await until(() =>
        pane().textContent.includes("Appearance reset to global defaults."),
      );
      check(
        displayNames.length === 2 &&
          displayNames[1][0] === null &&
          displayNames[1][1] === roomId &&
          nameColors.length === 2 &&
          nameColors[1][0] === null &&
          nameColors[1][1] === roomId,
        "Appearance reset clears both room overrides",
      );
      socket.receive(state);
      await until(
        () =>
          editName().parentElement.textContent.includes("Alice everywhere") &&
          editColor().querySelector(".name-color-swatch").dataset.nameColor ===
            "violet",
      );
      history.back();
      await until(overview);
      check(
        document.activeElement === row("Appearance"),
        "Back restores the Appearance row focus",
      );
      row("Notifications").click();
      await until(replies);
      check(
        new URLSearchParams(location.hash.slice(1)).get("info") ===
          "notifications",
        "settings page is in browser history",
      );
      check(replies().checked, "room initially inherits global defaults");
      const notificationRows = [
        ...pane().querySelectorAll("label.conversation-notification-row"),
      ];
      check(
        notificationRows.some(
          (label) => label.textContent === "@all mentions",
        ) &&
          notificationRows.some(
            (label) =>
              label.textContent ===
              "Exclude bot messages except replies to you",
          ) &&
          notificationRows.every((label) => {
            const text = label.querySelector("span").getBoundingClientRect();
            const input = label
              .querySelector('input[type="checkbox"]')
              .getBoundingClientRect();
            return text.right <= input.left;
          }),
        "default notification settings have right-aligned checkboxes",
      );
      const repliesCheckbox = replies();
      const mentionsCheckbox = pane().querySelector(
        "#conversation-notification_default_mentions_all",
      );
      const firstWrite = deferred();
      nextNotificationWrite = firstWrite.promise;
      repliesCheckbox.closest("label").querySelector("span").click();
      await until(() => patches.length === 1);
      check(
        replies() === repliesCheckbox &&
          !repliesCheckbox.checked &&
          !repliesCheckbox.disabled &&
          !mentionsCheckbox.disabled,
        "the checkbox updates in place and the row stays enabled during a save",
      );
      mentionsCheckbox.click();
      check(
        !mentionsCheckbox.checked && patches.length === 1,
        "the next checkbox updates while the earlier write is pending",
      );
      firstWrite.resolve();
      await until(() => patches.length === 2);
      const key = `notification_default_replies.${roomId}`;
      const mentionsKey = `notification_default_mentions_all.${roomId}`;
      check(
        patches[0][key] === "false" && patches[1][mentionsKey] === "false",
        "only the changed room preferences are sent, in click order",
      );
      check(
        !pane().querySelector(".notification-restore"),
        "the inline reset is gone",
      );
      const reset = button("Reset to global defaults");
      reset.click();
      const resetDialog = () => pane().querySelector("dialog[open]");
      await until(resetDialog);
      resetDialog().querySelector('button[value="cancel"]').click();
      await until(() => !resetDialog());
      check(
        patches.length === 2 && !replies().checked,
        "cancelling leaves overrides intact",
      );
      reset.click();
      await until(resetDialog);
      resetDialog().querySelector('button[value="reset"]').click();
      await until(
        () =>
          patches.length === 3 && replies().checked && mentionsCheckbox.checked,
      );
      check(
        patches[2][key] === null && patches[2][mentionsKey] === null,
        "confirming reset restores global defaults for this conversation",
      );
      const pendingWrite = deferred();
      nextNotificationWrite = pendingWrite.promise;
      replies().click();
      await until(() => patches.length === 4);
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(overview);
      row("Notifications").click();
      await until(replies);
      check(
        !replies().checked,
        "reopening Notifications preserves the pending checkbox value",
      );
      button("Reset to global defaults").click();
      await until(resetDialog);
      resetDialog().querySelector('button[value="reset"]').click();
      await until(() => !resetDialog() && replies().checked);
      pendingWrite.resolve();
      await until(() => patches.length === 5 && values[key] === undefined);
      check(
        patches[4][key] === null && replies().checked,
        "the reset follows and clears the pending save",
      );
      const filterKey = `notification.${roomId}`;
      async function checkUnclippedPicker(fallback) {
        const nativeShow = HTMLElement.prototype.showPopover;
        if (fallback) HTMLElement.prototype.showPopover = undefined;
        try {
          row("Add filter rule").click();
          await until(managementDialog);
          const control = () =>
            managementDialog().querySelector('[aria-haspopup="listbox"]');
          const popup = () =>
            managementDialog().querySelector('[role="listbox"]:not([inert])');
          control().click();
          await until(popup);
          [...popup().querySelectorAll('[role="option"]')]
            .find((item) => item.textContent.trim() === "Replies to you")
            .click();
          await until(() => !managementDialog().querySelector("input"));
          control().click();
          await until(
            () =>
              popup()?.getBoundingClientRect().height >
              Math.min(250, innerHeight / 2),
          );
          await until(
            () =>
              !popup()
                .getAnimations()
                .some((animation) => animation.playState === "running"),
          );
          const bounds = popup().getBoundingClientRect();
          const modal = managementDialog().getBoundingClientRect();
          check(
            bounds.top < modal.top || bounds.bottom > modal.bottom,
            "the picker can extend beyond a small dialog",
          );
          check(
            bounds.top >= 0 &&
              bounds.bottom <= innerHeight &&
              bounds.left >= 0 &&
              bounds.right <= innerWidth,
            "picker remains within the viewport",
          );
          popup().dispatchEvent(
            new KeyboardEvent("keydown", { key: "End", bubbles: true }),
          );
          await until(
            () => document.activeElement?.textContent.trim() === "No messages",
          );
          const last = document.activeElement.getBoundingClientRect();
          check(
            document.activeElement.contains(
              document.elementFromPoint(
                last.left + last.width / 2,
                last.top + last.height / 2,
              ),
            ),
            `the final option is reachable outside the dialog (fallback=${fallback}, trigger=${JSON.stringify(control().getBoundingClientRect().toJSON())}, modal=${JSON.stringify(managementDialog().getBoundingClientRect().toJSON())}, bounds=${JSON.stringify(popup().getBoundingClientRect().toJSON())}, option=${JSON.stringify(last.toJSON())}, hit=${document.elementFromPoint(last.left + last.width / 2, last.top + last.height / 2)?.outerHTML.slice(0, 200)})`,
          );
          popup().dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
          );
          await until(
            () => control().getAttribute("aria-expanded") === "false",
          );
          check(managementDialog().open, "Escape closes only the picker");
          control().click();
          await until(popup);
          managementDialog().close();
          await until(() => !managementDialog());
          await until(
            () => !pane().querySelector("[data-name-popup]:not([inert])"),
          );
          check(
            !pane().querySelector("[popover]:popover-open"),
            "closing the dialog dismisses its top-layer picker",
          );
        } finally {
          HTMLElement.prototype.showPopover = nativeShow;
        }
      }
      await checkUnclippedPicker(false);
      await checkUnclippedPicker(true);
      async function addRule(type, actor, keyword) {
        row("Add filter rule").click();
        await until(managementDialog);
        const choose = async (control, value) => {
          control.click();
          await until(() =>
            managementDialog().querySelector('[role="listbox"]:not([inert])'),
          );
          const option = [
            ...managementDialog().querySelectorAll(
              '[role="listbox"]:not([inert]) [role="option"]',
            ),
          ].find((option) => option.textContent.trim() === value);
          check(option, `themed picker offers ${value}`);
          option.click();
          await until(() => control.getAttribute("aria-expanded") === "false");
        };
        const labels = {
          user_is: "From a user",
          contains_media: "Contains an attachment",
        };
        await choose(
          managementDialog().querySelector('[aria-haspopup="listbox"]'),
          labels[type],
        );
        if (actor) {
          const actorField = () =>
            managementDialog().querySelectorAll('[aria-haspopup="listbox"]')[1];
          await until(actorField);
          await choose(actorField(), `@${actor}`);
        }
        if (keyword) {
          const input = managementDialog().querySelector('input[type="text"]');
          input.value = keyword;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
        await new Promise(requestAnimationFrame);
        managementDialog().querySelector('button[type="submit"]').click();
        await until(() => !managementDialog());
      }
      await addRule("user_is", "bob", "incident");
      await addRule("contains_media");
      await until(
        () =>
          values[filterKey] ===
          "user_is:bob contains_keyword:incident; contains_media",
      );
      check(
        replies().disabled,
        "custom rules override default notification matchers",
      );
      pane()
        .querySelector('button[aria-label="Remove rule contains_media"]')
        .click();
      await until(
        () => values[filterKey] === "user_is:bob contains_keyword:incident",
      );
      button("Reset to global defaults").click();
      await until(resetDialog);
      resetDialog().querySelector('button[value="reset"]').click();
      await until(() => values[filterKey] === undefined && !replies().disabled);
      check(
        !pane().querySelector(".conversation-rule-remove"),
        "reset clears the custom rules",
      );
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(overview);
      history.back();
      await until(() => !pane() && document.activeElement === trigger());
      check(
        tests.querySelector(".composer textarea") === composer &&
          location.hash === "#room=alpha&tab=files",
        "Back preserves the composer and the original route",
      );
      history.forward();
      await until(() => pane());
      const hero = pane().querySelector(".conversation-info-hero");
      const editRoom = hero.querySelector(
        'button[aria-label="Edit room name"]',
      );
      const penSize = () =>
        parseFloat(getComputedStyle(editRoom, "::before").width);
      const defaultPenSize = penSize();
      hero.style.setProperty("--conversation-title-size", "30px");
      const scaledPenSize = penSize();
      check(
        scaledPenSize > defaultPenSize && Math.abs(scaledPenSize - 32.4) < 0.05,
        "the pen scales to 108% of the room title font size",
      );
      editRoom.click();
      const roomNameField = () =>
        pane().querySelector('input[aria-label="Room name"]');
      await until(roomNameField);
      const rename = roomNameField();
      const renameIcons = hero.querySelectorAll(
        ".conversation-room-name-field .picker-icon",
      );
      check(
        renameIcons.length === 2 &&
          [...renameIcons].every(
            (icon) =>
              parseFloat(getComputedStyle(icon).width) === scaledPenSize,
          ),
        "the emoji and save icons scale with the room title too",
      );
      hero.style.removeProperty("--conversation-title-size");
      check(
        rename.value === "alpha" && document.activeElement === rename,
        "Edit focuses the current room name",
      );
      rename.setSelectionRange(rename.value.length, rename.value.length);
      pane().querySelector('button[aria-label="Choose emoji"]').click();
      const firstEmoji = () =>
        pane().querySelector(".conversation-room-emoji .emoji-grid button");
      await until(firstEmoji);
      const emoji = firstEmoji();
      const renamed = "alpha" + emoji.textContent;
      emoji.click();
      await until(() => rename.value === renamed);
      pane().querySelector('button[aria-label="Save room name"]').click();
      await until(() =>
        roomUpdates.some(
          ({ id, action, name }) =>
            id === roomId && action === "rename" && name === renamed,
        ),
      );
      socket.receive({
        ...state,
        rooms: [{ ...state.rooms[0], name: renamed }],
      });
      await until(
        () =>
          pane()?.querySelector(".conversation-room-title h2")?.textContent ===
          `#${renamed}`,
      );
      pane().querySelector("header button").click();
      await until(() => !pane());
      check(
        new URLSearchParams(location.hash.slice(1)).get("room") === renamed,
        "closing info preserves the renamed room route",
      );
      render(null, tests);
      history.replaceState(null, "", "#room=%40direct%3Abob&info=1");
      mount();
      await until(contactInfo);
      check(
        pane().querySelector("h2")?.textContent === "Bobby" &&
          pane().textContent.includes("@bob · Online"),
        "direct link shows the peer profile",
      );
      check(
        !row("Appearance") && !row("Exit group"),
        "DM omits room-only rows",
      );
      await until(() => mediaViews.some(([view]) => view === "@direct:bob"));
      row("Media and Docs").click();
      await until(() => pane().textContent.includes("No shared media."));
      check(
        JSON.stringify(
          mediaViews.filter(([view]) => view === "@direct:bob"),
        ) === JSON.stringify([["@direct:bob", "media"]]),
        "the preview and gallery share one direct media request",
      );
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(contactInfo);
      row("Notifications").click();
      await until(replies);
      check(
        replies().checked,
        "DM keeps its own applicable notification settings",
      );
      pane().querySelector('button[aria-label="Back to info"]').click();
      await until(contactInfo);
      check(
        !pane().textContent.includes("Members"),
        "DM shows no room member list",
      );
      pane().querySelector("header button").click();
      await until(() => !pane());
      check(
        location.hash === "#room=%40direct%3Abob",
        "the direct-link back button keeps the DM selected",
      );
      render(null, tests);
      history.replaceState(null, "", "#room=alpha&info=1");
      snapshot = {
        ...state,
        rooms: [{ ...state.rooms[0], owner: "bob", can_leave_room: true }],
      };
      mount();
      await until(overview);
      await until(() => tests.querySelector(".connection.online"));
      const leaveUpdate = () =>
        roomUpdates.find(({ action }) => action === "leave");
      row("Exit group").click();
      await until(
        () =>
          exitDialog().querySelector('button[value="exit"]') &&
          exitDialog().open,
      );
      exitDialog().querySelector('button[value="cancel"]').click();
      await until(() => !exitDialog().open && exitDialog().returnValue === "");
      check(!leaveUpdate(), "cancelling does not leave the group");
      row("Exit group").click();
      exitDialog().querySelector('button[value="exit"]').click();
      await until(leaveUpdate, () =>
        JSON.stringify({
          open: exitDialog().open,
          result: exitDialog().returnValue,
          error: pane().querySelector('[role="alert"]')?.textContent,
        }),
      );
      check(
        leaveUpdate().id === roomId,
        "confirming leaves the selected group",
      );
      check(
        !frames.some(({ text }) => text?.startsWith("/room ")),
        "Group Info never sends a slash command",
      );
      socket.receive({ ...state, rooms: [] });
      await until(
        () =>
          !pane() && !new URLSearchParams(location.hash.slice(1)).has("info"),
      );
      render(null, tests);
      history.replaceState(null, "", "#room=alpha&info=1");
      snapshot = state;
      mount();
      await until(overview);
      await until(() => tests.querySelector(".connection.online"));
      socket.receive({
        ...state,
        rooms: [{ ...state.rooms[0], can_clean_history: false }],
      });
      await until(() => !row("Clear chat"));
      check(
        row("Exit group") && row("Delete this Group"),
        "disabled cleanup policy hides only Clear chat even when grants remain",
      );
      socket.receive(state);
      await until(() => row("Clear chat"));
      const actionRows = [
        ...pane().querySelectorAll(
          ".conversation-settings-exit .conversation-settings-row",
        ),
      ];
      check(
        actionRows.map((row) => row.textContent.trim()).join("|") ===
          "Clear chat|Exit group|Delete this Group",
        "group actions have the requested order in one section",
      );
      check(
        getComputedStyle(row("Delete this Group").querySelector("svg"))
          .color === getComputedStyle(row("Delete this Group")).color,
        "delete icon uses the danger color",
      );
      const cleanupDialog = () =>
        pane().querySelector(".conversation-cleanup-dialog[open]");
      const cleanupButton = (text) =>
        [...cleanupDialog().querySelectorAll("button")].find(
          (button) => button.textContent.trim() === text,
        );
      row("Clear chat").click();
      await until(cleanupDialog);
      check(
        cleanupButton("Clear messages").disabled,
        "clearing is unavailable before matching",
      );
      dismissDialogBackdrop(cleanupDialog());
      await until(() => !cleanupDialog());
      check(
        !cleanupPreviews.length && !cleanups.length,
        "cancelling clear sends no request",
      );
      row("Clear chat").click();
      await until(cleanupDialog);
      cleanupButton("Match messages").click();
      await until(
        () => !cleanupButton("Clear messages").disabled,
        () =>
          JSON.stringify({
            cleanupPreviews,
            text: cleanupDialog()?.textContent,
          }),
      );
      check(
        cleanupPreviews[0].id === roomId &&
          cleanupPreviews[0].age === "7d" &&
          cleanupDialog().textContent.includes("3 messages match"),
        "dry run matches the selected room and age",
      );
      const age = cleanupDialog().querySelector('input[type="number"]');
      age.value = "14";
      age.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => cleanupButton("Clear messages").disabled);
      cleanupButton("Match messages").click();
      await until(
        () => !cleanupButton("Clear messages").disabled,
        () =>
          JSON.stringify({
            cleanupPreviews,
            text: cleanupDialog()?.textContent,
          }),
      );
      check(
        cleanupPreviews[1].age === "14d",
        "changing the age requires a new match",
      );
      cleanupError = new Error("Chat changed. Match messages again.");
      cleanupButton("Clear messages").click();
      await until(() => cleanupDialog().querySelector('[role="alert"]'));
      check(
        cleanupButton("Clear messages").disabled &&
          cleanups[0].preview === "preview-2",
        "a stale preview forces another match",
      );
      cleanupButton("Match messages").click();
      await until(
        () => !cleanupButton("Clear messages").disabled,
        () =>
          JSON.stringify({
            cleanupPreviews,
            text: cleanupDialog()?.textContent,
          }),
      );
      cleanupButton("Clear messages").click();
      await until(() => !cleanupDialog());
      check(
        cleanups[1].id === roomId &&
          cleanups[1].preview === "preview-3" &&
          pane().textContent.includes("Cleared 3 messages."),
        "clear uses only the reviewed preview and reports success",
      );
      const deleteDialog = () =>
        pane().querySelector(".conversation-delete-confirmation");
      row("Delete this Group").click();
      await until(() => deleteDialog().open);
      check(
        document.activeElement.value === "cancel",
        "delete initially focuses Cancel",
      );
      deleteDialog().querySelector('[value="cancel"]').click();
      await until(() => !deleteDialog().open);
      check(
        !roomUpdates.some(({ action }) => action === "delete"),
        "cancelling never deletes the group",
      );
      check(
        document.activeElement === row("Delete this Group"),
        "cancel restores delete trigger focus",
      );
      row("Delete this Group").click();
      deleteDialog().querySelector('[value="delete"]').click();
      await until(() =>
        roomUpdates.some(
          ({ id, action }) => id === roomId && action === "delete",
        ),
      );
    } finally {
      render(null, tests);
      if (savedSidebarWidth === null) localStorage.removeItem(sidebarWidthKey);
      else localStorage.setItem(sidebarWidthKey, savedSidebarWidth);
      window.WebSocket = Socket;
      httpImageCache.load = loadImage;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else Reflect.deleteProperty(navigator, "serviceWorker");
      api.attachmentShares = originalMedia;
      api.updateRoom = originalUpdateRoom;
      api.previewRoomCleanup = originalPreviewCleanup;
      api.clearRoomHistory = originalClearHistory;
      api.pinContact = originalPinContact;
      api.setDisplayName = originalSetDisplayName;
      api.color = originalColor;
      history.replaceState(null, "", url);
      disconnectPreferences();
    }
  });

  await test("room selection preserves fragments and restores the default view with Back", async () => {
    const Socket = window.WebSocket;
    const startTransition = document.startViewTransition;
    const transitions = [];
    if (startTransition) {
      document.startViewTransition = function (options) {
        const transition = startTransition.call(this, options);
        transitions.push({ transition, types: options.types });
        return transition;
      };
    }
    const url = location.href;
    const sidebar = localStorage.getItem("commonroom-sidebar-open");
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      close() {
        this.readyState = 3;
      }
    };
    localStorage.setItem("commonroom-sidebar-open", "true");
    history.replaceState(null, "", "#tab=files");
    const state = {
      ...empty,
      rooms: ["alpha", "beta"].map((name) => ({
        id: name,
        name,
        owner: "alice",
        permissions: ["w:message.create"],
        commands: [],
        members: ["alice"],
        messages: [],
      })),
      unread: Object.fromEntries(
        ["alpha", "beta"].map((name) => [
          name,
          { count: 0, first: null, through: 0, oldest: 0, revision: 0 },
        ]),
      ),
    };
    const mountChat = () =>
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: state,
          onLogout() {},
          appearance: {
            theme: "light",
            setTheme() {},
            seeds: defaultSeeds,
            setSeeds() {},
          },
        }),
        tests,
      );
    try {
      mountChat();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "alpha",
      );
      await sleep(100);
      check(
        location.hash === "#tab=files",
        "mount does not rewrite the default URL",
      );
      const narrow = matchMedia(mobileLayout).matches;
      const animated =
        narrow &&
        Boolean(startTransition) &&
        CSS.supports(
          "selector(:active-view-transition-type(mobile-forward))",
        ) &&
        matchMedia("(prefers-reduced-motion: no-preference)").matches;
      async function checkMotion(direction) {
        if (!animated) return;
        const { transition, types } = transitions.at(-1);
        check(
          types.includes(`mobile-${direction}`),
          `navigation to ${location.hash} animates ${direction} (started ${types.join(", ")})`,
        );
        await transition.ready;
        check(
          document.documentElement.matches(
            `:active-view-transition-type(mobile-${direction})`,
          ),
          "the browser activates the requested transition",
        );
        check(
          getComputedStyle(
            document.documentElement,
            "::view-transition-new(root)",
          ).animationName ===
            (direction === "forward" ? "mobile-slide-in" : "mobile-slide-out"),
          "the incoming screen uses the directional animation",
        );
        await transition.finished;
      }
      async function traverseHistory(direction, restored) {
        const count = transitions.length;
        history[direction]();
        await until(restored);
        check(
          transitions.length === count,
          `browser ${direction} restores the route without a second animation`,
        );
      }
      const touch = matchMedia("(hover: none) and (pointer: coarse)").matches;
      const list = tests.querySelector(".sidebar");
      const conversation = tests.querySelector(".conversation");
      if (!narrow) {
        const row = list.querySelector(".room-link");
        check(
          row.getBoundingClientRect().height === 48 &&
            !row.querySelector(".chat-row-details") &&
            row.querySelector(".chat-row-icon .hash").textContent === "#" &&
            getComputedStyle(row.querySelector(".chat-row-name")).fontWeight ===
              "400",
          "desktop chat rows use the compact single-line layout",
        );
        const brand = list.querySelector(".brand");
        const brandMark = brand.querySelector("svg.brand-mark");
        await until(() => brandMark?.getBBox().width > 0);
        const icon = new URL(
          brandMark.querySelector("use").getAttribute("href"),
          location.href,
        );
        check(
          icon.pathname.endsWith("/src/assets/commonroom.svg") &&
            icon.hash === "#brand-mark" &&
            brandMark.getAttribute("aria-hidden") === "true",
          "the sidebar loads the themed web SVG next to its wordmark",
        );
        check(
          getComputedStyle(brand).color ===
            getComputedStyle(tests.querySelector(".navigation-toggle")).color &&
            getComputedStyle(brandMark).color === getComputedStyle(brand).color,
          "the sidebar wordmark, logo outline, and toggle share the theme ink",
        );
      }
      if (narrow) {
        const row = list.querySelector(".room-link");
        const text = row
          .querySelector(".chat-row-details")
          .getBoundingClientRect();
        const icon = row
          .querySelector(".chat-row-icon")
          .getBoundingClientRect();
        const footer = list.querySelector(".profile").getBoundingClientRect();
        const sidebarBounds = list.getBoundingClientRect();
        check(
          list.querySelector("h1").textContent === "Chats" &&
            row.getBoundingClientRect().height === 72 &&
            icon.height === 44 &&
            icon.right <= text.left &&
            row.querySelector(".chat-row-icon .hash").textContent === "a",
          "mobile chat rows use the Chats title and a compact leading icon",
        );
        check(
          footer.left === sidebarBounds.left &&
            footer.right === sidebarBounds.right &&
            footer.bottom === sidebarBounds.bottom,
          "the mobile profile footer fills the sidebar width and reaches its bottom",
        );
        check(
          list.getBoundingClientRect().width === innerWidth,
          "the mobile home is a full-width conversation list",
        );
        check(
          conversation.inert,
          "the initial conversation is inactive behind the list",
        );
        list.querySelector(".room-link").click();
        await until(() => !conversation.inert);
        await checkMotion("forward");
        check(
          location.hash.includes("room=alpha"),
          "opening the default room also creates a history entry",
        );
        tests.querySelector(".conversation-back").click();
        await until(() => conversation.inert);
        await checkMotion("back");

        list.querySelector(".room-link").click();
        await until(() => !conversation.inert);
        await checkMotion("forward");
        const transitionCount = transitions.length;
        // Drive a real history traversal and model Safari's native swipe flag.
        const flag = Object.getOwnPropertyDescriptor(
          PopStateEvent.prototype,
          "hasUAVisualTransition",
        );
        Object.defineProperty(
          PopStateEvent.prototype,
          "hasUAVisualTransition",
          {
            configurable: true,
            get: () => true,
          },
        );
        try {
          history.back();
          await until(
            () => conversation.inert && location.hash === "#tab=files",
          );
          await sleep(50);
        } finally {
          if (flag)
            Object.defineProperty(
              PopStateEvent.prototype,
              "hasUAVisualTransition",
              flag,
            );
          else delete PopStateEvent.prototype.hasUAVisualTransition;
        }
        check(
          transitions.length === transitionCount,
          "native swipe and its hashchange do not start another animation",
        );
      }
      const beta = [...tests.querySelectorAll(".room-link")].find((button) =>
        button.textContent.includes("beta"),
      );
      check(beta, "second room is available");
      beta.click();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "beta",
      );
      const composer = tests.querySelector(".composer textarea");
      check(!composer.disabled, "the room has an available composer");
      check(
        (getComputedStyle(tests.querySelector(".composer-resize")).display ===
          "none") ===
          (matchMedia("(max-width: 700px)").matches || touch),
        "only the desktop composer exposes the manual resize handle",
      );
      if (narrow) {
        await until(
          () =>
            document.activeElement === tests.querySelector(".room-title h1"),
        );
        check(
          getComputedStyle(list).display === "none",
          "the conversation replaces the list",
        );
      } else {
        check(
          (document.activeElement === composer) === !touch,
          "only desktop selection focuses the composer",
        );
      }
      check(
        new URLSearchParams(location.hash.slice(1)).get("tab") === "files",
        "room changes preserve other fragment parameters",
      );
      await traverseHistory("back", () =>
        narrow
          ? conversation.inert
          : tests.querySelector(".room-title h1")?.textContent === "alpha",
      );
      check(
        location.hash === "#tab=files",
        "Back restores the default view and original fragment",
      );
      await traverseHistory(
        "forward",
        () =>
          !conversation.inert &&
          tests.querySelector(".room-title h1")?.textContent === "beta",
      );
      if (narrow) {
        tests.querySelector(".conversation-back").click();
        await until(
          () =>
            conversation.inert &&
            document.activeElement === list.querySelector("h1"),
        );
        await checkMotion("back");
        check(
          [...list.querySelectorAll(".room-link")].every(
            (button) =>
              getComputedStyle(button).backgroundColor === "rgba(0, 0, 0, 0)",
          ),
          "returning to the conversation list leaves every room unhighlighted",
        );
        tests.querySelector(".settings-toggle").click();
        await until(() => tests.querySelector("#user-profile"));
        await checkMotion("forward");
        const profile = tests.querySelector("#user-profile");
        const title = profile.querySelector("#user-profile-heading");
        const account = profile.querySelector('[data-profile-page="account"]');
        check(
          document.activeElement === title &&
            profile.getBoundingClientRect().width === innerWidth,
          "mobile Profile & Settings takes the full viewport and focuses its title",
        );
        account.click();
        await until(() => title.textContent === "Account");
        await checkMotion("forward");
        check(
          location.hash.includes("profile=account"),
          "Account has a history entry",
        );
        await traverseHistory(
          "back",
          () => title.textContent === "Profile & Settings",
        );
        await traverseHistory("forward", () => title.textContent === "Account");
        profile.querySelector('[aria-label="Back to profile"]').click();
        await until(() => document.activeElement === account);
        await checkMotion("back");
        profile.querySelector('[aria-label="Close profile"]').click();
        await until(() => !tests.querySelector("#user-profile"));
        await checkMotion("back");
        check(
          conversation.inert && getComputedStyle(list).display !== "none",
          "closing Profile & Settings returns to the conversation list",
        );
        beta.click();
        await until(
          () =>
            !conversation.inert &&
            tests.querySelector(".room-title h1")?.textContent === "beta",
        );
        history.replaceState(null, "", location.href);
        render(null, tests);
        mountChat();
        await sleep(100);
        const linkedConversation = tests.querySelector(".conversation");
        check(
          !linkedConversation.inert &&
            tests.querySelector(".room-title h1")?.textContent === "beta" &&
            document.activeElement !==
              tests.querySelector(".composer textarea"),
          "a direct room link opens the conversation without focusing the composer",
        );
        // Simulate a restored entry whose claimed predecessor is unavailable.
        history.replaceState({ commonroomFromList: true }, "", location.href);
        const go = history.go;
        try {
          history.go = () => {};
          tests.querySelector(".conversation-back").click();
          await until(() => linkedConversation.inert);
        } finally {
          history.go = go;
        }
        await checkMotion("back");
        check(
          location.hash === "#tab=files",
          "an in-app Back from a direct room link stays in Commonroom",
        );
        if (animated) {
          const nativeTransition = document.startViewTransition;
          const captures = [];
          document.startViewTransition = ({ update }) => {
            const finished = deferred();
            const capture = {
              skipped: false,
              finish() {
                update();
                finished.resolve();
              },
            };
            captures.push(capture);
            return {
              ready: Promise.resolve(),
              finished: finished.promise,
              skipTransition() {
                capture.skipped = true;
              },
            };
          };
          try {
            const [alpha, nextRoom] = tests.querySelectorAll(".room-link");
            const roomOpened = (name) =>
              !linkedConversation.inert &&
              tests.querySelector(".room-title h1").textContent === name &&
              new URLSearchParams(location.hash.slice(1)).get("room") === name;
            alpha.click();
            await until(() => roomOpened("alpha"));
            check(
              captures[0].skipped,
              "a stalled snapshot does not hold the room closed",
            );
            captures[0].finish();
            await traverseHistory("back", () => linkedConversation.inert);
            await traverseHistory("forward", () => roomOpened("alpha"));
            await traverseHistory("back", () => linkedConversation.inert);

            alpha.click();
            nextRoom.click();
            check(
              roomOpened("beta") &&
                captures.length === 2 &&
                captures[1].skipped,
              "the latest room opens immediately during an unfinished snapshot",
            );
            captures[1].finish();
            check(
              roomOpened("beta"),
              "a late snapshot cannot restore the earlier room",
            );
            await traverseHistory("back", () => linkedConversation.inert);
            await traverseHistory("forward", () => roomOpened("beta"));
          } finally {
            document.startViewTransition = nativeTransition;
          }
        }
      } else if (!touch) {
        composer.blur();
        const alpha = list.querySelector(".room-link");
        alpha.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerType: "touch",
            bubbles: true,
            isPrimary: true,
          }),
        );
        alpha.click();
        await until(
          () => tests.querySelector(".room-title h1")?.textContent === "alpha",
        );
        check(
          document.activeElement !== composer,
          "a touch activation on a fine-pointer layout skips autofocus",
        );
      }
      if (!animated)
        check(
          transitions.length === 0,
          "navigation works without starting a transition",
        );
    } finally {
      render(null, tests);
      if (startTransition) delete document.startViewTransition;
      window.WebSocket = Socket;
      history.replaceState(null, "", url);
      if (sidebar === null) localStorage.removeItem("commonroom-sidebar-open");
      else localStorage.setItem("commonroom-sidebar-open", sidebar);
    }
  });
}
