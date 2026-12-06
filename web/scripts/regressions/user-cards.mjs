import { UserCards } from "../../src/components/UserCard.tsx";
import { UserCardTrigger } from "../../src/components/UserCardTrigger.tsx";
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

export async function userCardsRegressions() {
  await test("user cards show profiles and open private messages", async () => {
    let messaged;
    render(
      h(
        UserCards,
        {
          state: {
            online: [],
            username: "alice",
            user_groups: { bob: ["admin"] },
          },
          onMessage: (name) => {
            messaged = name;
          },
        },
        h(UserCardTrigger, { name: "bob", label: "Bobby" }, "Bobby"),
      ),
      tests,
    );
    const trigger = tests.querySelector("button");
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    let card = document.querySelector(".user-card");
    check(card.querySelector("strong").textContent === "Bobby", "display name");
    check(
      card.textContent.includes("@bob") && card.textContent.includes("admin"),
      "username and group",
    );
    check(
      getComputedStyle(card.querySelector(".user-card-avatar")).display ===
        "none",
      "missing avatar leaves no placeholder or space",
    );
    const details = card
      .querySelector(".user-card-details")
      .getBoundingClientRect();
    const messageButton = card
      .querySelector(".primary")
      .getBoundingClientRect();
    check(
      messageButton.left >= details.right,
      "Message sits to the right of the profile details",
    );
    const bounds = card.getBoundingClientRect();
    check(bounds.height < 110, "card uses a short horizontal layout");
    check(bounds.left >= 0 && bounds.right <= innerWidth, "card fits viewport");
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => !document.querySelector(".user-card"));
    check(document.activeElement === trigger, "Escape restores focus");
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    card = document.querySelector(".user-card");
    card.querySelector(".primary").click();
    await until(() => !document.querySelector(".user-card"));
    check(messaged === "bob", "message uses username identity");
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    document.body.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true }),
    );
    await until(() => !document.querySelector(".user-card"));
  });

  await test("user cards expand from the clicked profile position", async () => {
    const animate = Element.prototype.animate;
    const openings = [];
    Element.prototype.animate = function (frames, options) {
      if (this.classList.contains("user-card"))
        openings.push({ frames, options, element: this });
      return animate.call(this, frames, options);
    };
    try {
      render(
        h(
          UserCards,
          {
            state: {
              online: [],
              username: "alice",
              avatars: {},
              user_groups: { bob: ["user"] },
            },
            onMessage() {},
          },
          h(
            "div",
            { style: { position: "fixed", left: "40px", top: "45vh" } },
            h(UserCardTrigger, { name: "bob" }, "Bob"),
          ),
        ),
        tests,
      );
      const trigger = tests.querySelector("button");
      const anchor = trigger.getBoundingClientRect();
      const point = { x: anchor.left + 4, y: anchor.top + 4 };
      trigger.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          detail: 1,
          clientX: point.x,
          clientY: point.y,
        }),
      );
      await until(() => document.querySelector(".user-card"));
      const card = document.querySelector(".user-card");
      check(
        Math.abs(parseFloat(card.style.left) - point.x) < 1 &&
          parseFloat(card.style.top) + card.offsetHeight <= anchor.top - 7,
        "card aligns with the click and opens above the trigger",
      );
      if (typeof card.showPopover === "function")
        check(card.matches(":popover-open"), "card opens in the top layer");
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        check(openings.length === 1, "opening has one animation");
        const { frames, options } = openings[0];
        check(
          frames[0].transform === "scale(0.15)" &&
            frames[1].transform === "scale(1)",
          "whole card expands to its natural size",
        );
        const [x, y] = frames[0].transformOrigin.split(" ").map(parseFloat);
        check(
          Math.abs(x + parseFloat(card.style.left) - point.x) < 1 &&
            Math.abs(y + parseFloat(card.style.top) - point.y) < 1,
          "expansion starts at the pointer position",
        );
        check(
          options.duration === 90 && options.easing === "ease-out",
          "opening uses faster timing with shared easing",
        );
        const left = card.style.left;
        const top = card.style.top;
        await sleep(160);
        check(
          card.style.left === left && card.style.top === top,
          "animation does not disturb card placement",
        );
      }
    } finally {
      Element.prototype.animate = animate;
    }
  });

  await test("user cards toggle by reversing their opening animation", async () => {
    render(
      h(
        UserCards,
        {
          state: {
            online: [],
            username: "alice",
            avatars: {},
            user_groups: { bob: ["user"] },
          },
          onMessage() {},
        },
        h(UserCardTrigger, { name: "bob" }, "Bob"),
      ),
      tests,
    );
    const trigger = tests.querySelector("button");
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    const card = document.querySelector(".user-card");
    const animation = card.getAnimations()[0];
    if (animation) {
      animation.finish();
      await sleep(20);
      trigger.click();
      await animation.ready;
      check(
        document.querySelector(".user-card") === card,
        "closing retains the current card until the animation completes",
      );
      check(
        animation.playbackRate < 0,
        "second click reverses the existing animation",
      );
      trigger.click();
      await animation.ready;
      check(
        animation.playbackRate > 0,
        "clicking during closure reopens without restarting",
      );
      animation.finish();
      await sleep(20);
      trigger.click();
      await animation.ready;
      animation.finish();
    } else {
      trigger.click();
    }
    await until(() => !document.querySelector(".user-card"));
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    check(
      document.querySelector(".user-card") !== card,
      "card can be opened again after closing",
    );
  });

  await test("user cards animate every dismissal and handle rapid toggles", async () => {
    render(
      h(
        UserCards,
        {
          state: {
            online: [],
            username: "alice",
            avatars: {},
            user_groups: { bob: ["user"] },
          },
          onMessage() {},
        },
        [
          h(UserCardTrigger, { name: "bob" }, "Bob"),
          h("button", { id: "outside-profile" }, "Outside"),
        ],
      ),
      tests,
    );
    const trigger = tests.querySelector("button");
    for (const dismiss of [
      () =>
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        ),
      () =>
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        ),
      () => tests.querySelector("#outside-profile").focus(),
    ]) {
      trigger.click();
      await until(() => document.querySelector(".user-card"));
      const card = document.querySelector(".user-card");
      const animation = card.getAnimations()[0];
      if (animation) {
        animation.finish();
        await sleep(20);
      }
      dismiss();
      if (animation) {
        check(
          animation.playbackRate < 0,
          "dismissal reverses the visible card",
        );
        check(
          document.querySelector(".user-card") === card,
          "dismissal does not remove the card before animating",
        );
      }
      await until(() => !document.querySelector(".user-card"));
    }
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    const animation = document.querySelector(".user-card").getAnimations()[0];
    if (animation) {
      animation.pause();
      animation.currentTime = 45;
      trigger.click();
      trigger.click();
      trigger.click();
      check(
        animation.playbackRate < 0,
        "a rapid click burst ends in the requested direction",
      );
      await until(() => !document.querySelector(".user-card"));
    }
  });

  await test("user cards keep their trigger uncovered near the bottom edge", async () => {
    render(
      h(
        UserCards,
        {
          state: {
            online: [],
            username: "alice",
            avatars: {},
            user_groups: { bob: ["user"] },
          },
          onMessage() {},
        },
        h(
          "div",
          { style: { position: "fixed", left: "20px", bottom: "20px" } },
          h(UserCardTrigger, { name: "bob" }, "Bob"),
        ),
      ),
      tests,
    );
    const trigger = tests.querySelector("button");
    trigger.click();
    await until(() => document.querySelector(".user-card"));
    const card = document.querySelector(".user-card");
    const animation = card.getAnimations()[0];
    if (animation) animation.finish();
    const anchor = trigger.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    check(
      bounds.bottom <= anchor.top - 7,
      "card opens above a trigger near the bottom",
    );
    check(
      document
        .elementFromPoint(
          anchor.left + anchor.width / 2,
          anchor.top + anchor.height / 2,
        )
        ?.closest("button") === trigger,
      "trigger stays clickable to close the card",
    );
  });

  await test("user cards label self, show presence and copy usernames", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    let copied;
    let recipient;
    let fail = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(text) {
          if (fail) throw new Error("Clipboard denied");
          copied = text;
        },
      },
    });
    try {
      render(
        h(
          UserCards,
          {
            state: {
              username: "alice",
              online: ["alice"],
              avatars: {},
              user_groups: { alice: ["admin"], bob: ["user"] },
            },
            onMessage(name) {
              recipient = name;
            },
          },
          [
            h(UserCardTrigger, { name: "alice", label: "Alice" }, "Alice"),
            h(UserCardTrigger, { name: "bob", label: "Bob" }, "Bob"),
          ],
        ),
        tests,
      );
      const [self, peer] = tests.querySelectorAll("button");
      self.click();
      await until(() => document.querySelector(".user-card"));
      let card = document.querySelector(".user-card");
      check(
        card.querySelector(".user-card-self")?.textContent === "You",
        "own card is labeled You",
      );
      check(
        card
          .querySelector(".user-card-presence")
          ?.getAttribute("aria-label") === "Online",
        "online presence is accessible",
      );
      card.querySelector(".user-card-username").click();
      await until(
        () =>
          card.querySelector(".user-card-username").textContent === "Copied",
      );
      check(copied === "@alice", "copy includes the username prefix");
      card.querySelector(".primary").click();
      await until(() => !document.querySelector(".user-card"));
      check(
        recipient === "alice",
        "own card opens a chat with the current user",
      );
      peer.click();
      await until(() => document.querySelector(".user-card"));
      card = document.querySelector(".user-card");
      check(
        !card.querySelector(".user-card-self") &&
          card.querySelector(".primary"),
        "peer card keeps Message and has no You label",
      );
      check(
        card
          .querySelector(".user-card-presence")
          ?.getAttribute("aria-label") === "Offline",
        "offline presence is accessible",
      );
      check(
        card.querySelector(".user-card-username").textContent === "@bob",
        "copy feedback resets for another profile",
      );
      fail = true;
      card.querySelector(".user-card-username").click();
      await until(
        () =>
          card.querySelector(".user-card-username").textContent ===
          "Couldn’t copy",
      );
      check(copied === "@alice", "failed copy does not report success");
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else delete navigator.clipboard;
    }
  });

  await test("user cards hide empty avatar triggers", async () => {
    render(
      h(
        UserCardTrigger,
        { name: "bob", avatar: true },
        h(Avatar, { name: "bob", url: undefined }),
      ),
      tests,
    );
    check(
      getComputedStyle(tests.querySelector(".avatar-trigger")).display ===
        "none",
      "empty avatar is neither clickable nor focusable",
    );
  });

  await test("user cards omit failed avatar images", async () => {
    render(
      h(
        UserCards,
        {
          state: {
            online: [],
            username: "alice",
            avatars: {
              bob: "/api/avatars/00000000-0000-0000-0000-000000000000/file",
            },
            user_groups: { bob: ["user"] },
          },
          onMessage() {},
        },
        h(UserCardTrigger, { name: "bob" }, "Bob"),
      ),
      tests,
    );
    tests.querySelector("button").click();
    await until(() => document.querySelector(".user-card"));
    const card = document.querySelector(".user-card");
    await until(() => !card.querySelector("img"));
    check(
      getComputedStyle(card.querySelector(".user-card-avatar")).display ===
        "none",
      "failed avatar leaves no placeholder or space",
    );
    check(
      card.querySelector(".primary").getBoundingClientRect().height < 30,
      "message button stays compact",
    );
  });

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

  await test("user cards start a new private chat without sending a message", async () => {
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
    history.replaceState(null, "", "#room=%40command");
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
      await until(() => tests.querySelector(".online-list .user-card-trigger"));
      tests.querySelector(".online-list .user-card-trigger").click();
      await until(() => document.querySelector(".user-card"));
      document.querySelector(".user-card .primary").click();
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
        !document.querySelector(".user-card"),
        "sidebar names switch chats without a profile card",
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
        !document.querySelector(".user-card"),
        "sidebar avatar area switches chats without a profile card",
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
