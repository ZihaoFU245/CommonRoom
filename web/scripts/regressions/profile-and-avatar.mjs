import {
  connectPreferences,
  disconnectPreferences,
} from "../../src/features/preferences/account.ts";
import { h, render } from "preact";
import { mobileLayout } from "../../src/features/preferences/inputFocus.ts";
import { Avatar } from "../../src/components/Avatar.tsx";
import { Chat } from "../../src/components/Chat.tsx";
import { api } from "../../src/api/client.ts";
import { defaultSeeds } from "../../src/features/preferences/palette.ts";
import {
  tests,
  sleep,
  check,
  until,
  test,
  message,
  empty,
} from "./harness.mjs";

export async function profileAndAvatarRegressions() {
  await test("the profile bell enables and mutes live private message alerts", async () => {
    const OriginalSocket = window.WebSocket;
    const OriginalNotification = window.Notification;
    const originalPushSettings = api.pushSettings;
    const originalPreferences = api.preferences;
    const originalResetFilters = api.resetNotificationFilters;
    const originalUrl = location.href;
    const shown = [];
    let socket;
    let values = {};
    let revision = 0;
    const save = async (patch, initialize) => {
      values = Object.fromEntries(
        Object.entries({
          ...values,
          ...patch,
          ...(initialize ? { notifications_muted: "true" } : {}),
        }).filter(([, value]) => value !== null),
      );
      return {
        values,
        sync: { instance: "notifications", revision: ++revision },
      };
    };
    await connectPreferences("browser-notification-test", save);
    api.pushSettings = async () => ({ public_key: null, installed: false });
    api.preferences = save;
    api.resetNotificationFilters = () =>
      save(
        Object.fromEntries(
          Object.keys(values)
            .filter(
              (key) =>
                key.startsWith("notification.") ||
                key.startsWith("notification_"),
            )
            .map((key) => [key, null]),
        ),
        false,
      );
    window.Notification = class {
      static permission = "granted";
      constructor(title, { body }) {
        shown.push({ title, body });
      }
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        socket = this;
        queueMicrotask(() => {
          this.onopen?.();
          this.receive(empty);
        });
      }
      receive(snapshot) {
        this.onmessage({ data: JSON.stringify(snapshot) });
      }
      close() {}
    };
    const bell = () => tests.querySelector(".notification-toggle");
    const incoming = (sequence) => ({
      ...message(sequence),
      from: "bob",
      to: "alice",
      private_id: "alice-bob",
    });
    const snapshot = (through) => ({
      ...empty,
      private_peers: ["bob"],
      private_access: {
        "@direct:bob": { id: "alice-bob", permissions: [], commands: [] },
      },
      direct: Array.from({ length: through }, (_, index) =>
        incoming(index + 1),
      ),
      unread: {
        "@direct:bob": {
          count: through,
          first: 1,
          through,
          oldest: 1,
          revision: through,
        },
      },
    });
    try {
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: empty,
          onLogout() {},
          appearance: {
            theme: "light",
            seeds: defaultSeeds,
            setTheme() {},
            setSeeds() {},
          },
        }),
        tests,
      );
      await until(() => socket && bell());
      bell().click();
      await until(() => bell()?.getAttribute("aria-pressed") === "true");
      socket.receive(snapshot(1));
      const notice = {
        kind: "notification",
        id: "fresh",
        view: "@direct:bob",
        title: "bob",
        body: "hello",
      };
      socket.receive(notice);
      check(
        shown[0]?.title === "bob" && shown[0]?.body === "hello",
        "a live DM shows the sender and message without requiring a mention",
      );
      bell().click();
      await until(() => bell()?.getAttribute("aria-pressed") === "false");
      socket.receive(snapshot(2));
      check(
        values.notifications_muted === "true",
        "mute is saved on the server",
      );
      socket.receive({ ...notice, id: "after-mute" });
      await until(
        () => tests.querySelector(".unread-badge")?.textContent === "2",
      );
      check(shown.length === 1, "a muted bell silences the next DM");

      if (!tests.querySelector('[aria-label="Settings"]'))
        tests.querySelector('[aria-label="Open navigation"]').click();
      await until(() => tests.querySelector('[aria-label="Settings"]'));
      tests.querySelector('[aria-label="Settings"]').click();
      await until(() =>
        tests.querySelector('[data-profile-page="notifications"]'),
      );
      tests.querySelector('[data-profile-page="notifications"]').click();
      const panel = () =>
        tests.querySelector(
          '.profile-settings-content[aria-label="Notifications"]',
        );
      await until(() =>
        panel()?.textContent.includes("disabled on this server"),
      );
      check(
        panel().querySelectorAll(".notification-device button").length === 1 &&
          panel().querySelector(".notification-device .primary")
            ?.textContent === "Install",
        "background notifications show the single applicable accent action",
      );
      const setting = (key) => panel().querySelector(`#settings-${key}`);
      const sender = setting("notification_exclude_bots");
      const mentions = setting("notification_exclude_bot_mentions");
      check(
        sender.checked && mentions.checked,
        "both bot filters default to enabled",
      );
      sender.click();
      await until(
        () =>
          values.notification_exclude_bots === "false" &&
          !sender.checked &&
          !mentions.disabled,
      );
      mentions.click();
      await until(
        () =>
          values.notification_exclude_bots === "false" &&
          values.notification_exclude_bot_mentions === "false",
      );
      const scopePicker = () => panel().querySelector("#notification-scope");
      async function chooseScope(label) {
        scopePicker().click();
        const option = () =>
          [...panel().querySelectorAll('[role="option"]:not([inert] *)')].find(
            (item) => item.textContent.trim() === label,
          );
        await until(option);
        option().click();
        await until(() => scopePicker().textContent.trim() === label);
      }
      const incomingDms = () => setting("notification_default_direct");
      await chooseScope("@direct:bob");
      check(incomingDms().checked, "DM defaults inherit the global setting");
      incomingDms().click();
      await until(
        () =>
          values["notification_default_direct.alice-bob"] === "false" &&
          !incomingDms().checked,
      );
      await chooseScope("Global");
      check(
        incomingDms().checked,
        "a DM override leaves the global setting enabled",
      );
      await chooseScope("@direct:bob");
      check(!incomingDms().checked, "the selected DM displays its override");
      [...panel().querySelectorAll("button")]
        .find((button) => button.textContent === "Use global defaults")
        .click();
      await until(
        () =>
          values["notification_default_direct.alice-bob"] === undefined &&
          incomingDms().checked,
      );
      tests.querySelector('[aria-label="Back to profile"]').click();
      await until(() => !tests.querySelector('[aria-label="Back to profile"]'));
      tests.querySelector('[aria-label="Close profile"]').click();
      await until(() => !tests.querySelector("#user-profile"));
      location.hash = new URLSearchParams({ room: "@direct:bob" }).toString();
      await until(() => tests.querySelector(".composer textarea"));
      const input = tests.querySelector(".composer textarea");
      async function submit(text) {
        input.value = text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(50);
        input.form.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      }
      await submit("/man notifications");
      await until(() => tests.textContent.includes("Actor and keyword"));
      for (const [partial, completed] of [
        ["/notifications fil", "/notifications filter "],
        ["/notifications filter @a", "/notifications filter @all "],
        ["/notifications filter @all he", "/notifications filter @all here "],
      ]) {
        input.value = partial;
        input.setSelectionRange(partial.length, partial.length);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(50);
        input.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            bubbles: true,
            cancelable: true,
          }),
        );
        await until(() => input.value === completed);
      }
      await submit(input.value);
      await until(() => values["notification.alice-bob"] === "@all");
      await submit("/notifications filter none here");
      await until(() => values["notification.alice-bob"] === "none");
      await submit("/notifications status");
      await until(() =>
        [...tests.querySelectorAll(".console-output table tbody tr")].some(
          (row) =>
            row.children[0]?.textContent === "@direct:bob" &&
            row.children[1]?.textContent === "none",
        ),
      );
      const statusWidget = () => tests.querySelector(".notification-status");
      const defaultFilters = () =>
        [...statusWidget().querySelectorAll("tbody tr")]
          .filter((row) => row.children[0]?.textContent === "Global")
          .map((row) => row.children[1]?.textContent);
      const defaults = [
        "Direct mentions",
        "@all mentions",
        "Replies to you",
        "Incoming DMs",
      ];
      check(
        defaultFilters().join() === defaults.join(),
        "each global default matcher has its own row",
      );
      for (const cell of statusWidget().querySelectorAll(
        "thead th, tbody th:first-child",
      )) {
        const text = document.createRange();
        text.selectNodeContents(cell);
        check(
          text.getClientRects().length === 1,
          `the notification table keeps ${cell.textContent} on one line`,
        );
      }
      statusWidget()
        .querySelector('[aria-label="Delete Direct mentions from Global"]')
        .click();
      await until(
        () =>
          defaultFilters().join() === defaults.slice(1).join() &&
          values.notification_default_mentions_me === "false",
      );
      const deleteFilter = () =>
        statusWidget()?.querySelector(
          '[aria-label="Delete notification filter for @direct:bob"]',
        );
      deleteFilter().click();
      await until(
        () => !deleteFilter() && values["notification.alice-bob"] === undefined,
      );
      await submit("/notifications filter all global");
      await until(() => values["notification.global"] === "all");
      await until(() =>
        statusWidget()?.querySelector(
          '[aria-label="Delete notification filter for Global"]',
        ),
      );
      [...statusWidget().querySelectorAll("button")]
        .find((button) => button.textContent === "Reset to default")
        .click();
      await until(
        () =>
          defaultFilters().join() === defaults.join() &&
          values.notification_default_mentions_me === undefined &&
          values["notification.global"] === undefined,
      );
      check(
        values.notifications_muted === "true" &&
          values.notification_exclude_bots === undefined &&
          values.notification_exclude_bot_mentions === undefined,
        "reset clears filters and preserves mute",
      );
    } finally {
      render(null, tests);
      window.WebSocket = OriginalSocket;
      window.Notification = OriginalNotification;
      api.pushSettings = originalPushSettings;
      api.preferences = originalPreferences;
      api.resetNotificationFilters = originalResetFilters;
      history.replaceState(null, "", originalUrl);
      disconnectPreferences();
    }
  });

  await test("renaming an account reveals its cached avatar without a refresh", async () => {
    const source = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><rect width="28" height="28" fill="orange"/></svg>')}`;
    const draw = (name) =>
      render(h(Avatar, { name, url: undefined, preview: source }), tests);
    draw("alice");
    await until(() => tests.querySelector("img:not([hidden])")?.complete);
    draw("alice-renamed");
    await until(() => tests.querySelector("img:not([hidden])")?.complete);
    check(
      tests.querySelectorAll("img").length === 1,
      "rename leaves one visible avatar",
    );
  });

  await test("Contact Info starts a new private chat without sending a message", async () => {
    const Socket = window.WebSocket;
    const url = location.href;
    const sidebar = localStorage.getItem("commonroom-sidebar-open");
    const frames = [];
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify(state) });
        });
      }
      send(frame) {
        frames.push(JSON.parse(frame));
      }
      close() {
        this.readyState = 3;
      }
    };
    localStorage.setItem("commonroom-sidebar-open", "true");
    history.replaceState(null, "", "#room=%40direct%3Aalice");
    const state = {
      ...empty,
      users: ["alice", "bob"],
      online: ["bob"],
      display_names: { bob: "Bobby" },
      user_groups: { bob: ["user"] },
      private_peers: ["alice"],
      private_permissions: ["w:message.create"],
    };
    try {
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
      tests.querySelector(".online-toggle").click();
      await until(() =>
        tests.querySelector(".online-list .contact-info-trigger"),
      );
      tests.querySelector(".online-list .contact-info-trigger").click();
      await until(() =>
        tests.querySelector(".conversation-info .conversation-message"),
      );
      tests.querySelector(".conversation-info .conversation-message").click();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "Bobby",
      );
      await sleep(100);
      check(
        new URLSearchParams(location.hash.slice(1)).get("room") ===
          "@direct:bob",
        "private draft remains selected",
      );
      check(
        tests.querySelector(".composer textarea:not(:disabled)"),
        "private draft accepts messages",
      );
      check(
        !frames.some((frame) => frame.kind === "command"),
        "opening a private draft sends no command",
      );
      const alice = [...tests.querySelectorAll("button.room-link")].find(
        (button) => button.textContent.includes("alice"),
      );
      check(alice, "existing private chat is a navigation button");
      alice.querySelector("span[title='alice']").click();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "alice",
      );
      check(
        !tests.querySelector(".conversation-info"),
        "sidebar names switch chats without opening Contact Info",
      );
      const bob = [...tests.querySelectorAll("button.room-link")].find(
        (button) => button.textContent.includes("Bobby"),
      );
      check(bob, "new private draft is a navigation button");
      check(
        bob.querySelector(".chat-row-icon .hash").textContent ===
          (matchMedia(mobileLayout).matches ? "B" : "↗"),
        "a private chat without an avatar uses its display-name initial on mobile",
      );
      bob.querySelector(".private-chat-icon").click();
      await until(
        () => tests.querySelector(".room-title h1")?.textContent === "Bobby",
      );
      check(
        !tests.querySelector(".conversation-info"),
        "sidebar avatar area switches chats without opening Contact Info",
      );
    } finally {
      render(null, tests);
      window.WebSocket = Socket;
      history.replaceState(null, "", url);
      if (sidebar === null) localStorage.removeItem("commonroom-sidebar-open");
      else localStorage.setItem("commonroom-sidebar-open", sidebar);
    }
  });
}
