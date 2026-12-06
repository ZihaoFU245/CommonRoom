import {
  connectPreferences,
  disconnectPreferences,
  preferenceValue,
} from "../../src/features/preferences/account.ts";
import { h, render } from "preact";
import { prefersManualTextInput } from "../../src/features/preferences/inputFocus.ts";
import { Chat } from "../../src/components/Chat.tsx";
import { api } from "../../src/api/client.ts";
import {
  defaultSeeds,
  contrast,
} from "../../src/features/preferences/palette.ts";
import { applyAppearance } from "../../src/features/preferences/appearance.ts";
import {
  tests,
  sleep,
  check,
  until,
  deferred,
  test,
  message,
  empty,
} from "./harness.mjs";

export async function profileAppearanceRegressions() {
  await test("chat colors update for newly disclosed live and paged authors and reset in place", async () => {
    const OriginalSocket = window.WebSocket;
    const route = { url: location.href, state: history.state };
    let socket;
    const enterSendKey = "commonroom-always-send-with-enter";
    const preferenceKeys = [
      "commonroom-name-colors",
      "commonroom-name-borders",
      "commonroom-message-bars",
      "commonroom-message-bar-opacity",
      enterSendKey,
    ];
    const savedPreferences = preferenceKeys.map((key) =>
      localStorage.getItem(key),
    );
    for (const key of preferenceKeys) localStorage.removeItem(key);
    localStorage.setItem("commonroom-name-colors", "off");
    localStorage.setItem("commonroom-message-bars", "off");
    let preferenceState = {
      values: {
        name_colors: "false",
        message_bars: "false",
        name_borders: "false",
      },
      sync: { instance: "preferences", revision: 0 },
    };
    await connectPreferences(
      "browser-color-test",
      async (patch, initialize) => {
        preferenceState = {
          values: initialize
            ? { ...patch, ...preferenceState.values }
            : { ...preferenceState.values, ...patch },
          sync: {
            instance: "preferences",
            revision: preferenceState.sync.revision + 1,
          },
        };
        return preferenceState;
      },
    );
    const requests = [];
    function wire(value, enabled) {
      const copy = structuredClone(value);
      if (!enabled) {
        delete copy.colors;
        delete copy.color_version;
        delete copy.name_colors;
        for (const room of copy.rooms ?? []) {
          delete room.colors;
          delete room.name_colors;
        }
      }
      return copy;
    }
    class TestSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor(url) {
        this.colors = new URL(url).searchParams.get("colors") === "1";
        socket = this;
        queueMicrotask(() => {
          this.onopen?.();
          this.receive(state);
        });
      }
      receive(value) {
        this.onmessage?.({ data: JSON.stringify(wire(value, this.colors)) });
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    const current = {
      ...message(100),
      reply: { id: "quoted", from: "bob", text: "Quoted message" },
    };
    const old = { ...message(1), from: "carol" };
    const live = { ...message(101), from: "bob" };
    let state = {
      ...empty,
      permissions: [],
      colors: { alice: "purple" },
      color_version: "instance:1",
      rooms: [
        {
          name: "team",
          id: "stable",
          owner: "alice",
          permissions: ["r:message.read", "w:account.color.own"],
          commands: [],
          members: [],
          colors: {},
          messages: [current],
        },
      ],
      unread: {
        team: { revision: 1, count: 0, first: null, oldest: 1, through: 100 },
      },
    };
    let includeOld = false;
    api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
    api.read = async () => ({ ok: true });
    api.me = async (enabled) => wire(state, enabled);
    api.history = async (_view, _signal, range, enabled) => {
      requests.push(enabled);
      includeOld ||= range.before !== undefined;
      const reset = state.color_version === "instance:2";
      return wire(
        {
          view: "team",
          messages: [
            ...(includeOld ? [old] : []),
            current,
            ...(state.unread.team.through === 101 ? [live] : []),
          ],
          revision: state.unread.team.revision,
          has_before: !includeOld,
          has_after: false,
          name_colors: {
            version: state.color_version,
            values: {
              alice: null,
              ...(includeOld ? { carol: reset ? null : "teal" } : {}),
              ...(state.unread.team.through === 101
                ? { bob: reset ? null : "red" }
                : {}),
            },
          },
        },
        enabled,
      );
    };
    window.WebSocket = TestSocket;
    const author = (name) =>
      [...tests.querySelectorAll(".message-author")].find(
        (element) => element.textContent === name,
      );
    try {
      history.replaceState(
        null,
        "",
        location.pathname + location.search + "#room=team",
      );
      render(
        h(Chat, {
          appUpdate: { available: false },
          initial: state,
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
      await until(() => socket && requests.length > 0 && author("alice"));
      check(
        !socket.colors && requests.every((enabled) => !enabled),
        "disabled requests omit color opt-in",
      );
      check(
        !author("alice").hasAttribute("data-name-color"),
        "saved opt-out hides name colors",
      );
      check(
        getComputedStyle(author("alice")).borderLeftWidth === "0px",
        "name borders default off",
      );
      check(
        getComputedStyle(tests.querySelector(".message-body"))
          .borderLeftWidth === "0px",
        "saved opt-out hides message side bars",
      );
      const quote = tests.querySelector(".reply-quote");
      const quoteAuthor = quote.querySelector(":scope > strong");
      const quotePreview = quote.querySelector(":scope > span");
      check(
        getComputedStyle(quote).borderLeftWidth === "4px",
        "original reply quote bar survives with add-ons off",
      );
      check(
        quoteAuthor.textContent.trim() === "bob" &&
          quotePreview.textContent === "Quoted message" &&
          quotePreview.getBoundingClientRect().top >=
            quoteAuthor.getBoundingClientRect().bottom,
        "the quote shows just the author on the first line and the excerpt below",
      );
      check(
        !performance
          .getEntriesByType("resource")
          .some((entry) => entry.name.includes("NameColorSettings.tsx")),
        "color picker stays unloaded while disabled",
      );
      async function selectSettingsTab(label) {
        const back = tests.querySelector('[aria-label="Back to profile"]');
        if (back) {
          back.click();
          await until(
            () => !tests.querySelector('[aria-label="Back to profile"]'),
          );
        }
        [...tests.querySelectorAll("[data-profile-page]")]
          .find((button) => button.textContent === label)
          .click();
        await until(() =>
          tests.querySelector(
            `.profile-settings-content[aria-label="${label}"]`,
          ),
        );
      }
      async function preferences() {
        if (!tests.querySelector('[aria-label="Settings"]')) {
          tests.querySelector('[aria-label="Open navigation"]').click();
          await until(() => tests.querySelector('[aria-label="Settings"]'));
        }
        tests.querySelector('[aria-label="Settings"]').click();
        await until(() => tests.querySelector("#user-profile"));
        await selectSettingsTab("Preferences");
      }
      await preferences();
      const enterToggle = tests.querySelector("#enter-send");
      const textarea = tests.querySelector('textarea[name="message"]');
      const pressEnter = (options = {}) => {
        const event = new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          ...options,
        });
        return !textarea.dispatchEvent(event);
      };
      textarea.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          isPrimary: true,
          pointerType: "touch",
        }),
      );
      check(
        !enterToggle.checked && !pressEnter(),
        "Enter defaults to a newline after touch input",
      );
      enterToggle.click();
      await until(() => textarea.enterKeyHint === "send");
      check(
        localStorage.getItem(enterSendKey) === "true" &&
          pressEnter() &&
          !pressEnter({ shiftKey: true }) &&
          !pressEnter({ isComposing: true }),
        "the saved browser override sends with Enter after touch without consuming Shift+Enter or IME",
      );
      enterToggle.click();
      await until(() => textarea.enterKeyHint === "enter");
      check(
        !pressEnter() && localStorage.getItem(enterSendKey) === "false",
        "disabling the override restores touch Return for newlines",
      );
      textarea.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          isPrimary: true,
          pointerType: "mouse",
        }),
      );
      const colorToggle = tests.querySelector(
        '[aria-describedby="name-colors-preference-description"]',
      );
      const barsToggle = tests.querySelector(
        '[aria-describedby="message-bars-preference-description"]',
      );
      const bordersToggle = tests.querySelector(
        '[aria-describedby="name-borders-preference-description"]',
      );
      check(
        !colorToggle.checked && !barsToggle.checked && !bordersToggle.checked,
        "disabled preferences start unchecked",
      );
      colorToggle.click();
      barsToggle.click();
      bordersToggle.click();
      await until(() => socket.colors);
      check(
        !tests.querySelector("#name-color-scope, #message-bar-opacity"),
        "Preferences contains the display toggles without the appearance controls",
      );
      check(
        !performance
          .getEntriesByType("resource")
          .some((entry) => entry.name.includes("NameColorSettings.tsx")),
        "color picker stays unloaded until Appearance opens",
      );
      await selectSettingsTab("Appearance");
      await until(() => tests.querySelector("#name-color-scope"));
      const resetAppearance = tests.querySelector(
        'header [aria-label="Reset appearance defaults"]',
      );
      check(resetAppearance, "the Appearance header contains the reset action");
      resetAppearance.click();
      const confirmation = tests.querySelector("dialog[open]");
      check(
        confirmation?.textContent.includes("Reset appearance defaults?"),
        "reset asks for confirmation",
      );
      confirmation.querySelector('button[value="cancel"]').click();
      await until(() => !tests.querySelector("dialog[open]"));
      await until(() =>
        performance
          .getEntriesByType("resource")
          .some((entry) => entry.name.includes("NameColorSettings.tsx")),
      );
      const motion = !window.matchMedia("(prefers-reduced-motion: reduce)")
        .matches;
      const scopeToggle = tests.querySelector("#name-color-scope");
      check(
        scopeToggle.tagName === "BUTTON",
        "scope selector uses the themed custom control",
      );
      await sleep(70);
      scopeToggle.click();
      await until(
        () => document.activeElement?.getAttribute("aria-selected") === "true",
      );
      const scopes = tests.querySelector("#name-color-scopes");
      if (motion)
        await until(() =>
          scopes
            .getAnimations()
            .some((animation) => animation.playState === "running"),
        );
      check(
        getComputedStyle(scopes).backgroundColor ===
          getComputedStyle(tests.querySelector("#user-profile"))
            .backgroundColor,
        "scope menu uses the settings surface",
      );
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      check(
        document.activeElement.textContent.trim() === "#team",
        "scope menu supports arrow-key navigation",
      );
      document.activeElement.click();
      await until(() => scopeToggle.textContent.trim() === "#team");
      check(
        document.activeElement === scopeToggle,
        "scope selection restores trigger focus",
      );
      await until(() => !tests.querySelector("#name-color-scopes"));
      const colorPickerToggle = tests.querySelector(
        ".name-color-toggle:not(.name-scope-toggle)",
      );
      colorPickerToggle.click();
      await until(() => tests.querySelector("#name-color-options"));
      const picker = tests.querySelector("#name-color-options");
      if (motion)
        await until(() =>
          picker
            .getAnimations()
            .some((animation) => animation.playState === "running"),
        );
      picker.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(
        () => colorPickerToggle.getAttribute("aria-expanded") === "false",
      );
      check(
        document.activeElement === colorPickerToggle &&
          tests.querySelector("#user-profile"),
        `picker Escape returns focus without closing Settings: active=${document.activeElement?.outerHTML.slice(0, 200)}, profile=${!!tests.querySelector("#user-profile")}`,
      );

      await until(
        () => getComputedStyle(author("alice")).borderLeftWidth === "1px",
      );
      check(
        getComputedStyle(tests.querySelector(".message-content"))
          .borderLeftWidth === "3px",
        "message side bars can be enabled independently",
      );
      const opacity = tests.querySelector("#message-bar-opacity");
      check(
        opacity?.value === "50",
        "message bars start at a softer 50% opacity",
      );
      const nameColor = getComputedStyle(author("alice")).color;
      const quoteColor = getComputedStyle(
        tests.querySelector(".reply-quote"),
      ).borderLeftColor;
      const opacityCanvas = document.createElement("canvas");
      opacityCanvas.width = opacityCanvas.height = 1;
      const opacityContext = opacityCanvas.getContext("2d");
      for (const value of [20, 0, 100, 50]) {
        opacity.value = String(value);
        opacity.dispatchEvent(new Event("input", { bubbles: true }));
        await until(
          () =>
            tests
              .querySelector(".chat-shell")
              .style.getPropertyValue("--message-bar-opacity") === `${value}%`,
        );
        opacityContext.clearRect(0, 0, 1, 1);
        opacityContext.fillStyle = getComputedStyle(
          tests.querySelector(".message-content"),
        ).borderLeftColor;
        opacityContext.fillRect(0, 0, 1, 1);
        const alpha = opacityContext.getImageData(0, 0, 1, 1).data[3];
        check(
          Math.abs(alpha - value * 2.55) <= 1,
          `bar paints at ${value}% opacity`,
        );
        check(
          getComputedStyle(author("alice")).color === nameColor,
          "opacity does not fade author text",
        );
        check(
          getComputedStyle(tests.querySelector(".reply-quote"))
            .borderLeftColor === quoteColor,
          "opacity does not fade the reply quote bar",
        );
        check(
          preferenceValue("message_bar_opacity", "") === String(value),
          "opacity preference is saved",
        );
        check(
          opacity.getAttribute("aria-valuetext") === `${value}%`,
          "slider announces its percentage",
        );
      }
      const outerBar = tests
        .querySelector(".message-content")
        .getBoundingClientRect();
      const quoteBar = tests
        .querySelector(".reply-quote")
        .getBoundingClientRect();
      const messageBody = tests
        .querySelector(".message-body")
        .getBoundingClientRect();
      check(
        quoteBar.left >= outerBar.left + 14,
        "reply bar is inset from the full message bar",
      );
      check(
        quoteBar.top >= outerBar.top &&
          messageBody.bottom <= outerBar.bottom + 1,
        "outer bar spans reply and body",
      );
      check(
        getComputedStyle(tests.querySelector(".message-body"))
          .borderLeftWidth === "0px",
        "message body has no duplicate bar",
      );
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      function hex(color) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return (
          "#" +
          [...context.getImageData(0, 0, 1, 1).data]
            .slice(0, 3)
            .map((channel) => channel.toString(16).padStart(2, "0"))
            .join("")
        );
      }
      for (const [theme, base, accent] of [
        ["light", "#fcfcfc", "#1924be"],
        ["dark", "#070708", "#878787"],
        ["custom", "#0f2018", "#3ddc84"],
        ["custom", "#fdf6e3", "#ffe066"],
        ["custom", "#767676", "#ffffff"],
      ]) {
        applyAppearance(theme, false, { base, accent });
        const badge = getComputedStyle(author("alice"));
        check(
          contrast(hex(badge.color), hex(badge.backgroundColor)) >= 4.5,
          `${theme} ${base}: badge text remains readable`,
        );
        check(
          parseFloat(badge.paddingLeft) <= 5 && badge.borderRadius === "4px",
          "name badge remains restrained across themes",
        );
        scopeToggle.click();
        await until(() =>
          tests.querySelector("#name-color-scopes:not([inert])"),
        );
        const menu = tests.querySelector("#name-color-scopes:not([inert])");
        check(
          getComputedStyle(menu).backgroundColor ===
            getComputedStyle(tests.querySelector("#user-profile"))
              .backgroundColor,
          `${theme}: scope menu follows the current surface`,
        );
        menu.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
        await until(() => !tests.querySelector("#name-color-scopes"));
      }
      applyAppearance("light", false, defaultSeeds);

      await selectSettingsTab("Preferences");
      tests
        .querySelector(
          '[aria-describedby="message-bars-preference-description"]',
        )
        .click();
      tests
        .querySelector(
          '[aria-describedby="name-borders-preference-description"]',
        )
        .click();
      await until(
        () => getComputedStyle(author("alice")).borderLeftWidth === "0px",
      );
      check(
        getComputedStyle(tests.querySelector(".reply-quote"))
          .borderLeftWidth === "4px",
        "turning message bars off retains reply quote bar",
      );
      await selectSettingsTab("Appearance");
      check(
        !tests.querySelector("#message-bar-opacity"),
        "Appearance hides the opacity slider when bars are disabled",
      );
      tests.querySelector('[aria-label="Back to profile"]').click();
      await until(() => !tests.querySelector('[aria-label="Back to profile"]'));
      tests.querySelector('[aria-label="Close profile"]').click();
      await until(() => !tests.querySelector("#user-profile"));
      state = {
        ...state,
        rooms: [{ ...state.rooms[0], messages: [current, live] }],
        unread: { team: { ...state.unread.team, revision: 2, through: 101 } },
      };
      socket.receive({
        kind: "conversation",
        view: "team",
        id: "stable",
        messages: [current, live],
        unread: state.unread.team,
        name_colors: {
          version: state.color_version,
          values: { alice: null, bob: "red" },
        },
      });
      await until(() => author("bob")?.dataset.nameColor === "red");
      check(
        getComputedStyle(author("bob")).color === "rgb(220, 38, 38)",
        "live author paints its scoped red",
      );
      const viewport = tests.querySelector(".message-list");
      viewport.scrollTop = 100;
      viewport.dispatchEvent(new Event("scroll"));
      await sleep(30);
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      viewport.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -100, bubbles: true }),
      );
      await until(() => author("carol")?.dataset.nameColor === "teal");
      check(
        getComputedStyle(author("carol")).color === "rgb(15, 118, 110)",
        "paged author paints teal",
      );
      state = {
        ...state,
        color_version: "instance:2",
        rooms: [{ ...state.rooms[0], colors: {} }],
      };
      socket.receive(state);
      await until(
        () =>
          author("carol") && !author("carol").hasAttribute("data-name-color"),
      );
      check(
        !author("bob")?.hasAttribute("data-name-color"),
        "reset removes cached live author color",
      );
      await preferences();
      const afterEnabled = requests.length;
      tests
        .querySelector(
          '[aria-describedby="name-colors-preference-description"]',
        )
        .click();
      await until(() => !socket.colors);
      await selectSettingsTab("Appearance");
      check(
        !tests.querySelector(".name-color-setting"),
        "Appearance hides the picker when name colors are disabled",
      );
      tests.querySelector('[aria-label="Back to profile"]').click();
      await until(() => !tests.querySelector('[aria-label="Back to profile"]'));
      tests.querySelector('[aria-label="Close profile"]').click();
      await until(() => !tests.querySelector("#user-profile"));
      check(
        requests.slice(afterEnabled).every((enabled) => !enabled),
        "disabled requests stop fetching colors",
      );
    } finally {
      render(null, tests);
      window.WebSocket = OriginalSocket;
      history.replaceState(route.state, "", route.url);
      applyAppearance("light", false, defaultSeeds);
      disconnectPreferences();
      preferenceKeys.forEach((key, i) => {
        const value = savedPreferences[i];
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      });
    }
  });

  await test("color picker previews locally, applies once and preserves keyboard focus through saves", async () => {
    const { NameColorSettings } =
      await import("../../src/components/settings/NameColorSettings.tsx");
    let state = {
      ...empty,
      permissions: [],
      colors: { alice: "red" },
    };
    const writes = [];
    let saving;
    function draw() {
      render(
        h(
          "div",
          { class: "conversation-info-scroll" },
          h(NameColorSettings, {
            state,
            onNameColorChange(color, room) {
              writes.push({ color, room });
              saving = deferred();
              return saving.promise;
            },
          }),
          h("button", { id: "elsewhere" }, "Elsewhere"),
        ),
        tests,
      );
    }
    draw();
    const trigger = tests.querySelector(
      ".name-color-toggle:not(.name-scope-toggle)",
    );
    const panel = () => tests.querySelector("#name-color-options:not([inert])");
    async function open() {
      trigger.focus();
      trigger.click();
      await until(panel);
    }
    const action = (label) =>
      [...panel().querySelectorAll("button")].find(
        (button) => button.textContent === label,
      );
    await open();
    for (const color of ["blue", "green", "pink", "teal", "violet", "orange"]) {
      const option = panel().querySelector(
        `.name-color-option[data-name-color="${color}"]`,
      );
      option.focus();
      option.click();
      await until(
        () =>
          panel().querySelector(".name-color-preview strong").dataset
            .nameColor === color,
      );
    }
    check(
      writes.length === 0,
      "comparing more than four swatches never writes to the server",
    );
    check(
      state.colors.alice === "red",
      "preview leaves the saved profile unchanged",
    );
    action("Cancel").click();
    await until(() => !panel());
    check(document.activeElement === trigger, "Cancel restores focus");
    await open();
    check(
      panel()
        .querySelector('.name-color-option[data-name-color="red"]')
        .getAttribute("aria-pressed") === "true",
      "cancelled draft is discarded",
    );
    panel().querySelector('.name-color-option[data-name-color="blue"]').click();
    await until(
      () =>
        panel()
          .querySelector('.name-color-option[data-name-color="blue"]')
          .getAttribute("aria-pressed") === "true",
    );
    action("Apply").click();
    await until(() => trigger.getAttribute("aria-disabled") === "true");
    check(
      writes.length === 1 &&
        writes[0].color === "blue" &&
        writes[0].room === null,
      "Apply submits exactly one final color",
    );
    check(
      document.activeElement === action("Saving…"),
      "saving keeps Apply focused and displays its pending state",
    );
    trigger.click();
    check(
      panel(),
      "saving keeps the draft open and blocks toggling the picker",
    );
    state = { ...state, colors: { alice: "blue" } };
    draw();
    saving.resolve();
    await until(() => trigger.getAttribute("aria-disabled") === "false");
    check(document.activeElement === trigger, "success retains focus");
    await open();
    panel().querySelector('.name-color-option[data-name-color="pink"]').click();
    await until(
      () =>
        panel()
          .querySelector('.name-color-option[data-name-color="pink"]')
          .getAttribute("aria-pressed") === "true",
    );
    action("Apply").click();
    await until(() => trigger.getAttribute("aria-disabled") === "true");
    const elsewhere = tests.querySelector("#elsewhere");
    elsewhere.focus();
    saving.reject(new Error("Try again later"));
    await until(() => tests.querySelector('[role="alert"]'));
    check(
      document.activeElement === elsewhere,
      "rejected save never steals focus back",
    );
    check(
      trigger.textContent.includes("Blue"),
      "failure retains the saved color",
    );
    await open();
    panel()
      .querySelector('.name-color-option[data-name-color="green"]')
      .click();
    await until(
      () =>
        panel()
          .querySelector('.name-color-option[data-name-color="green"]')
          .getAttribute("aria-pressed") === "true",
    );
    panel().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => !panel());
    check(
      writes.length === 2 && document.activeElement === trigger,
      "Escape cancels without a write",
    );
    await open();
    panel().querySelector('.name-color-option[data-name-color="teal"]').click();
    elsewhere.focus();
    await until(() => !panel());
    check(
      writes.length === 2,
      "outside focus dismisses the preview without saving",
    );
  });

  await test("color settings keep the root available and expose only authorized room scopes", async () => {
    const { NameColorSettings } =
      await import("../../src/components/settings/NameColorSettings.tsx");
    const baseRoom = {
      name: "allowed",
      id: "allowed-id",
      owner: "bob",
      permissions: ["w:account.color.own"],
      colors: { alice: "blue" },
    };
    let state = {
      ...empty,
      permissions: [],
      rooms: [
        baseRoom,
        {
          ...baseRoom,
          name: "revoked",
          id: "revoked-id",
          permissions: ["r:message.read"],
        },
        {
          ...baseRoom,
          name: "managed",
          id: "managed-id",
          permissions: ["w:account.color.any"],
        },
      ],
    };
    function draw() {
      render(
        h(NameColorSettings, { state, onNameColorChange: async () => {} }),
        tests,
      );
    }
    draw();
    tests.querySelector("#name-color-scope").click();
    await until(() => tests.querySelector("#name-color-scopes:not([inert])"));
    const scopes = [
      ...tests.querySelectorAll(
        '#name-color-scopes:not([inert]) [role="option"]',
      ),
    ];
    check(
      scopes.map((item) => item.textContent.trim()).join(",") ===
        "Everywhere,#allowed,#managed",
      "root needs no grant; revoked rooms stay absent; any enables room control",
    );
    scopes[1].click();
    await until(
      () =>
        tests.querySelector("#name-color-scope").textContent.trim() ===
        "#allowed",
    );
    state = {
      ...state,
      rooms: state.rooms.map((room) => ({ ...room, permissions: [] })),
    };
    draw();
    await until(
      () =>
        tests.querySelector("#name-color-scope").textContent.trim() ===
        "Everywhere",
    );
    check(
      tests.querySelector("#name-color-value").textContent === "Default",
      "revocation falls back to editing the root, without using the room's saved value",
    );
  });

  await test("name-color menus survive mouse clicks without native button focus", async () => {
    const { NameColorSettings } =
      await import("../../src/components/settings/NameColorSettings.tsx");
    render(
      h(
        "section",
        { class: "conversation-info-scroll", tabIndex: 0 },
        h(NameColorSettings, {
          state: { ...empty, colors: { alice: "red" } },
          onNameColorChange: async () => {},
        }),
      ),
      tests,
    );
    const section = tests.querySelector("section");
    const trigger = tests.querySelector(
      ".name-color-toggle:not(.name-scope-toggle)",
    );
    const panel = () => tests.querySelector("#name-color-options:not([inert])");
    function mouseClick(button) {
      button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      const down = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      // macOS Safari does not focus clicked buttons. Model its default focus
      // fallback to the surrounding focusable dialog content instead.
      if (button.dispatchEvent(down)) section.focus();
      button.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      button.click();
    }
    mouseClick(trigger);
    await until(panel);
    mouseClick(
      panel().querySelector('.name-color-option[data-name-color="blue"]'),
    );
    await sleep(20);
    check(
      panel()?.querySelector(".name-color-preview strong").dataset.nameColor ===
        "blue",
      "swatch mouse activation keeps the picker open and previews the chosen color",
    );
    const cancel = [...panel().querySelectorAll("button")].find(
      (button) => button.textContent === "Cancel",
    );
    mouseClick(cancel);
    await until(() => !panel());
    check(
      document.activeElement === trigger,
      "Cancel restores focus after a pointer click",
    );
    mouseClick(trigger);
    await until(panel);
    section.focus();
    await until(() => !panel());
    check(!panel(), "keyboard focus leaving the menu still dismisses it");
  });

  for (const failure of [
    { status: 403, message: "Permission to change this color was revoked." },
    {
      status: 503,
      message: "Storage unavailable.",
      display: "Couldn't save your changes right now. Please try again.",
    },
    {
      status: 502,
      message: "Server request failed (502).",
      plain: true,
      display: "Couldn't save your changes right now. Please try again.",
    },
    {
      message: "Network connection lost.",
      display:
        "Disconnected from the server. Check your connection and try again.",
    },
  ]) {
    await test(`color save failures stay visible and preserve retry drafts (${failure.status ?? "network"})`, async () => {
      const { NameColorSettings } =
        await import("../../src/components/settings/NameColorSettings.tsx");
      const originalFetch = window.fetch;
      let fail = true,
        requests = 0;
      window.fetch = async () => {
        requests++;
        if (!fail) return new Response(JSON.stringify({ ok: true }));
        if (!failure.status) throw new TypeError(failure.message);
        return new Response(
          failure.plain
            ? "Bad gateway"
            : JSON.stringify({ error: failure.message }),
          { status: failure.status },
        );
      };
      try {
        render(
          h(NameColorSettings, {
            state: { ...empty, colors: { alice: "red" } },
            onNameColorChange: api.color,
          }),
          tests,
        );
        tests
          .querySelector(".name-color-toggle:not(.name-scope-toggle)")
          .click();
        const panel = () =>
          tests.querySelector("#name-color-options:not([inert])");
        await until(panel);
        panel().style.maxHeight = "160px";
        panel()
          .querySelector('[data-name-color="blue"].name-color-option')
          .click();
        await until(
          () =>
            panel().querySelector('.name-color-option[aria-pressed="true"]')
              .dataset.nameColor === "blue",
        );
        panel().querySelector(".primary").click();
        panel().querySelector(".primary").click();
        await until(() => tests.querySelector('[role="alert"]'));
        check(
          requests === 1,
          "repeated Apply clicks cannot duplicate an in-flight save",
        );
        check(
          panel()?.querySelector('[role="alert"]').textContent ===
            (failure.display ?? failure.message),
          "the server or network error is visible beside Apply",
        );
        const alert = panel()
          .querySelector('[role="alert"]')
          .getBoundingClientRect();
        const bounds = panel().getBoundingClientRect();
        check(
          alert.top >= bounds.top - 1 && alert.bottom <= bounds.bottom + 1,
          "the error scrolls into view in a constrained picker within scroll rounding",
        );
        check(
          panel().querySelector('.name-color-option[aria-pressed="true"]')
            .dataset.nameColor === "blue",
          "failed color choice stays selected for retry",
        );
        check(
          !tests.querySelector('[role="status"]'),
          "failure never reports success",
        );
        fail = false;
        panel().querySelector(".primary").click();
        await until(() => !panel());
        check(requests === 2, "retry sends exactly one additional request");
        check(
          tests.querySelector('[role="status"]').textContent ===
            "Name color saved.",
          "success is reported only after acknowledgement",
        );
      } finally {
        window.fetch = originalFetch;
      }
    });
  }

  await test("closing scope menus hide scrollbars throughout their exit animation", async () => {
    const { ScopePicker } =
      await import("../../src/components/settings/ScopePicker.tsx");
    const scopes = [
      { id: null, label: "Everywhere" },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `room-${index}`,
        label: `#room-${index}`,
      })),
    ];
    render(
      h(ScopePicker, {
        id: "closing-scope",
        label: "Scope",
        scopes,
        selected: scopes[0],
        saving: false,
        onChoose: () => {},
      }),
      tests,
    );
    await sleep(70);
    tests.querySelector("#closing-scope").click();
    await until(() => tests.querySelector("#closing-scopes:not([inert])"));
    const panel = tests.querySelector("#closing-scopes:not([inert])");
    await sleep(150);
    check(
      getComputedStyle(panel).overflowY === "auto" &&
        panel.scrollHeight > panel.clientHeight,
      "long menus remain scrollable while open",
    );
    panel.scrollTop = 40;
    panel.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    let samples = 0;
    while (tests.contains(panel)) {
      if (panel.hasAttribute("inert")) {
        const style = getComputedStyle(panel);
        check(
          style.overflowY === "hidden" && style.overflowX === "hidden",
          "exiting menu never exposes a scrollbar",
        );
        samples++;
      }
      if (samples > 60) throw new Error("scope popup exit did not finish");
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    check(samples > 0, "sampled the retained closing popup");
  });

  await test("display name scopes default globally, save authorized room overrides and retain drafts", async () => {
    const { AccountEditor } =
      await import("../../src/components/settings/AccountEditor.tsx");
    const { DisplayName } =
      await import("../../src/components/DisplayName.tsx");
    const { DisplayNamesContext } =
      await import("../../src/components/DisplayNamesContext.ts");
    let props = {
      state: {
        ...empty,
        display_names: { alice: "Alice Smith" },
        rooms: [
          {
            id: "a-id",
            name: "a",
            permissions: ["w:account.displayname.own"],
            display_names: { alice: "Room Alice" },
          },
          {
            id: "b-id",
            name: "roomB",
            permissions: ["w:account.displayname.any"],
          },
          { id: "locked", name: "locked", permissions: [] },
          {
            id: "private",
            name: "@private:alice:bob",
            permissions: ["w:account.displayname.own"],
          },
        ],
      },
      pending: false,
      onAccountCommand: async () => {
        throw new Error("unexpected username command");
      },
    };
    let requests = [];
    let reject = true;
    const originalFetch = window.fetch;
    window.fetch = async (url, options) => {
      check(
        String(url).endsWith("/api/displayname"),
        "uses the display name endpoint",
      );
      requests.push(JSON.parse(options.body));
      return new Response(
        JSON.stringify(reject ? { error: "Try again" } : { ok: true }),
        {
          status: reject ? 503 : 200,
          headers: { "content-type": "application/json" },
        },
      );
    };
    try {
      render(h(AccountEditor, props), tests);
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector("#account-displayname"));
      const input = tests.querySelector("#account-displayname");
      if (prefersManualTextInput())
        check(
          document.activeElement !== input,
          "touch leaves text entry opt-in",
        );
      else await until(() => document.activeElement === input);
      const scope = tests.querySelector("#displayname-scope");
      check(
        scope.textContent.trim() === "Everywhere",
        "scope defaults to Everywhere",
      );
      scope.click();
      await until(() =>
        tests.querySelector("#displayname-scopes:not([inert])"),
      );
      const options = tests.querySelector("#displayname-scopes:not([inert])");
      check(
        [...options.querySelectorAll('[role="option"]')]
          .map((option) => option.textContent.trim())
          .join(",") === "Everywhere,#a,#roomB",
        "only authorized room scopes are offered",
      );
      const surface = document.createElement("span");
      surface.style.backgroundColor = "var(--paper)";
      tests.append(surface);
      for (const theme of ["light", "dark"]) {
        applyAppearance(theme, false, defaultSeeds);
        check(
          getComputedStyle(options).backgroundColor ===
            getComputedStyle(surface).backgroundColor,
          `${theme}: dropdown follows the theme surface`,
        );
        check(
          getComputedStyle(options.querySelector('[aria-selected="true"]'))
            .outlineStyle === "none",
          "focused options have no outline border",
        );
      }
      applyAppearance("light", false, defaultSeeds);
      surface.remove();
      options.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => scope.getAttribute("aria-expanded") === "false");
      check(
        document.activeElement === scope,
        "Escape restores focus to the scope toggle",
      );
      async function chooseScope(label) {
        if (!prefersManualTextInput())
          await until(
            () =>
              document.activeElement ===
              tests.querySelector("#account-displayname"),
          );
        tests.querySelector("#displayname-scope").click();
        await until(() =>
          tests.querySelector("#displayname-scopes:not([inert])"),
        );
        const panel = tests.querySelector("#displayname-scopes:not([inert])");
        [...panel.querySelectorAll('[role="option"]')]
          .find((option) => option.textContent.trim() === label)
          .click();
        await until(
          () =>
            tests
              .querySelector("#displayname-scope")
              .getAttribute("aria-expanded") === "false",
        );
      }
      for (const width of [1100, 360]) {
        tests.style.width = `${width}px`;
        const inputBounds = input.getBoundingClientRect();
        const scopeBounds = scope.getBoundingClientRect();
        check(
          scopeBounds.left >= inputBounds.right &&
            Math.abs(scopeBounds.top - inputBounds.top) < 1,
          `scope sits to the right at ${width}px`,
        );
        check(
          scopeBounds.right <= tests.getBoundingClientRect().right + 1,
          "controls fit the viewport",
        );
      }
      tests.style.width = "";
      input.value = "New Display Name";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(10);
      const submit = () =>
        tests
          .querySelector("form")
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
      submit();
      await until(() => tests.querySelector('[role="alert"]'));
      check(input.value === "New Display Name", "failure retains the draft");
      props = {
        ...props,
        state: { ...props.state, display_names: { alice: "Alice Smith" } },
      };
      render(h(AccountEditor, props), tests);
      await sleep(20);
      check(
        input.value === "New Display Name",
        "unrelated snapshots retain the draft",
      );
      reject = false;
      submit();
      await until(() => !tests.querySelector("#account-displayname"));
      check(
        requests.every(
          (request) =>
            request.value === "New Display Name" && request.room === undefined,
        ),
        "settings writes only the global default",
      );
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector("#account-displayname"));
      const blank = tests.querySelector("#account-displayname");
      blank.value = "";
      blank.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(10);
      submit();
      await until(() => requests.at(-1).value === null);
      await until(() => !tests.querySelector("#account-displayname"));
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector("#account-displayname"));
      await chooseScope("#a");
      await until(
        () =>
          tests.querySelector("#account-displayname").value === "Room Alice",
      );
      const roomInput = tests.querySelector("#account-displayname");
      check(
        roomInput.placeholder === "Alice Smith",
        "room placeholder shows the global fallback",
      );
      roomInput.value = "Scoped Name";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(10);
      for (const scopeLabel of ["#roomB", "Everywhere", "#a"]) {
        roomInput.focus();
        await chooseScope(scopeLabel);
        await sleep(30);
        check(
          roomInput.value === "Scoped Name",
          "changing scope preserves the typed name",
        );
      }
      submit();
      await until(() => !tests.querySelector("#account-displayname"));
      check(
        requests.at(-1).room === "a-id" &&
          requests.at(-1).value === "Scoped Name",
        "room save uses the stable room ID",
      );
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector("#account-displayname"));
      check(
        tests.querySelector("#displayname-scope").textContent.trim() ===
          "Everywhere",
        "reopening starts at Everywhere",
      );
      await chooseScope("#roomB");
      await until(
        () => tests.querySelector("#account-displayname").value === "",
      );
      const clearedDraft = tests.querySelector("#account-displayname");
      clearedDraft.dispatchEvent(new Event("input", { bubbles: true }));
      for (const scopeLabel of ["#a", "#roomB"]) {
        clearedDraft.focus();
        await chooseScope(scopeLabel);
        await sleep(30);
        check(
          clearedDraft.value === "",
          "cleared drafts remain blank when changing scope",
        );
      }
      submit();
      await until(() => !tests.querySelector("#account-displayname"));
      check(
        requests.at(-1).room === "b-id" && requests.at(-1).value === null,
        "clearing a room restores inheritance",
      );
      render(
        h(
          DisplayNamesContext.Provider,
          { value: { alice: "Same", bob: "Same" } },
          h(
            "div",
            {},
            h(DisplayName, { name: "alice" }),
            h(DisplayName, { name: "bob" }),
            h(DisplayName, { name: "constructor" }),
          ),
        ),
        tests,
      );
      check(
        tests.querySelector('[title="alice"]').textContent === "Same",
        "first duplicate retains username tooltip",
      );
      check(
        tests.querySelector('[title="bob"]').textContent === "Same",
        "second duplicate retains its own tooltip",
      );
      check(
        tests.querySelector('[title="constructor"]').textContent ===
          "constructor",
        "unset names safely fall back to username",
      );
    } finally {
      tests.style.width = "";
      window.fetch = originalFetch;
    }
  });

  for (const change of ["revoke", "remove"]) {
    await test(`display name drafts keep their scope when rooms ${change} access`, async () => {
      const { AccountEditor } =
        await import("../../src/components/settings/AccountEditor.tsx");
      let props = {
        state: {
          ...empty,
          display_names: { alice: "Global Alice" },
          rooms: [
            {
              id: "review-room",
              name: "review",
              permissions: ["w:account.displayname.own"],
              display_names: { alice: "Room Alice" },
            },
          ],
        },
        pending: false,
        onAccountCommand: async () => ({ kind: "notice", id: 1, text: "ok" }),
      };
      const saved = [];
      api.setDisplayName = async (value, room) => {
        saved.push({ value, room });
        return { ok: true };
      };
      render(h(AccountEditor, props), tests);
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector("#account-displayname"));
      if (!prefersManualTextInput())
        await until(
          () =>
            tests.querySelector("#account-displayname") ===
            document.activeElement,
        );
      tests.querySelector("#displayname-scope").click();
      await until(() =>
        tests.querySelector("#displayname-scopes:not([inert])"),
      );
      [
        ...tests.querySelectorAll(
          '#displayname-scopes:not([inert]) [role="option"]',
        ),
      ]
        .find((option) => option.textContent.trim() === "#review")
        .click();
      await until(
        () =>
          tests.querySelector("#account-displayname").value === "Room Alice",
      );
      const input = tests.querySelector("#account-displayname");
      input.value = "Unsaved Room Draft";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(30);
      const originalState = props.state;
      props = {
        ...props,
        state: {
          ...props.state,
          rooms:
            change === "remove"
              ? []
              : props.state.rooms.map((room) => ({ ...room, permissions: [] })),
        },
      };
      render(h(AccountEditor, props), tests);
      const save = () =>
        tests.querySelector(
          '#account-displayname-editor button[type="submit"]',
        );
      await until(() => save().disabled);
      check(
        tests.querySelector("#displayname-scope").textContent.trim() ===
          "#review",
        "unavailable scope never switches to Everywhere",
      );
      check(
        input.value === "Unsaved Room Draft",
        "draft survives loss of room authority",
      );
      check(
        tests
          .querySelector('[role="alert"]')
          .textContent.includes("Choose an available scope"),
        "unavailable scope is explained",
      );
      tests
        .querySelector("#account-displayname-editor")
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await sleep(20);
      check(
        saved.length === 0,
        "invalid scope cannot send even a programmatic form submission",
      );
      props = { ...props, state: originalState };
      render(h(AccountEditor, props), tests);
      await until(() => !save().disabled);
      check(
        input.value === "Unsaved Room Draft" &&
          tests.querySelector("#displayname-scope").textContent.trim() ===
            "#review",
        "restoring authority preserves the original target and draft",
      );
      props = { ...props, state: { ...props.state, rooms: [] } };
      render(h(AccountEditor, props), tests);
      await until(() => save().disabled);
      tests.querySelector("#displayname-scope").click();
      await until(() =>
        tests.querySelector("#displayname-scopes:not([inert])"),
      );
      [
        ...tests.querySelectorAll(
          '#displayname-scopes:not([inert]) [role="option"]',
        ),
      ]
        .find((option) => option.textContent.trim() === "Everywhere")
        .click();
      await until(() => !save().disabled);
      tests
        .querySelector("#account-displayname-editor")
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await until(() => saved.length === 1);
      check(
        saved[0].room === undefined && saved[0].value === "Unsaved Room Draft",
        "only explicit scope selection can redirect a draft globally",
      );
    });
  }

  await test("display name mapping stays compact and animates edit controls", async () => {
    const { DisplayNameRecords } =
      await import("../../src/components/settings/DisplayNameRecords.tsx");
    const props = {
      records: [
        { id: null, name: "Bob", scope: "Global", editable: true },
        { id: "room", name: "Bobby", scope: "#review", editable: true },
      ],
      saving: false,
      removingScope: undefined,
      onRemove: () => {},
    };
    const show = (editing) =>
      render(h(DisplayNameRecords, { ...props, editing }), tests);
    const frame = () =>
      new Promise((resolve) => requestAnimationFrame(resolve));
    try {
      tests.style.width = "1100px";
      show(false);
      await sleep(150);
      const table = tests.querySelector("table");
      const row = table.querySelector("tbody tr");
      const scope = row.cells[1];
      check(
        table.getBoundingClientRect().width < 250,
        "short mappings do not stretch across a wide screen",
      );
      check(
        scope.getBoundingClientRect().left -
          row.cells[0].getBoundingClientRect().left <
          80,
        "scope stays close to the name",
      );
      const reveal = row.querySelector(".displayname-record-action-reveal");
      const button = reveal.querySelector("button");
      for (const editing of [true, false, true]) {
        const before = reveal.getBoundingClientRect().width;
        show(editing);
        await frame();
        await frame();
        const intermediate = reveal.getBoundingClientRect().width;
        if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
          check(
            intermediate > 0 && intermediate < 64,
            "edit controls have an intermediate animated width",
          );
        }
        await sleep(160);
        const after = reveal.getBoundingClientRect().width;
        check(
          editing ? after > before : after < before,
          "controls expand and collapse",
        );
        check(
          tests.querySelector("table") === table &&
            table.querySelector("tbody tr") === row,
          "table and rows remain mounted",
        );
        check(
          button.disabled === !editing && row.cells[2].inert === !editing,
          "hidden controls cannot receive focus or clicks",
        );
      }
      props.records = [
        {
          id: "long",
          name: "LongDisplayName".repeat(18),
          scope: `#${"long-room".repeat(20)}`,
          editable: true,
        },
      ];
      for (const width of [1100, 320, 180]) {
        tests.style.width = `${width}px`;
        show(true);
        await sleep(300);
        check(
          tests.querySelector("table").getBoundingClientRect().width <=
            width + 1,
          `long mappings fit at ${width}px`,
        );
      }
    } finally {
      tests.style.width = "";
    }
  });

  await test("display name records show explicit scopes and remove only the selected record", async () => {
    const { AccountEditor } =
      await import("../../src/components/settings/AccountEditor.tsx");
    let props = {
      state: {
        ...empty,
        username: "bob",
        display_names: { bob: "Bob" },
        rooms: [
          {
            id: "a-id",
            name: "a",
            permissions: ["w:account.displayname.own"],
            display_names: { bob: "Bobby" },
          },
          { id: "b-id", name: "b", permissions: ["w:account.displayname.own"] },
          {
            id: "managed-id",
            name: "managed",
            permissions: [],
            display_names: { bob: "Managed Bob" },
          },
        ],
      },
      pending: false,
      onAccountCommand: async () => {
        throw new Error("unexpected command");
      },
    };
    let reject = true;
    const requests = [];
    const originalFetch = window.fetch;
    window.fetch = async (url, options) => {
      check(String(url).endsWith("/api/displayname"), "uses the profile API");
      const input = JSON.parse(options.body);
      requests.push(input);
      if (!reject) {
        const state = { ...props.state };
        if (input.room)
          state.rooms = state.rooms.map((room) => {
            if (room.id !== input.room) return room;
            const names = { ...room.display_names };
            delete names.bob;
            return { ...room, display_names: names };
          });
        else {
          state.display_names = { ...state.display_names };
          delete state.display_names.bob;
        }
        props = { ...props, state };
        render(h(AccountEditor, props), tests);
      }
      return new Response(
        JSON.stringify(reject ? { error: "Unavailable" } : { ok: true }),
        {
          status: reject ? 503 : 200,
          headers: { "content-type": "application/json" },
        },
      );
    };
    try {
      render(h(AccountEditor, props), tests);
      const rows = () => [
        ...tests.querySelectorAll(".displayname-records tbody tr"),
      ];
      check(
        rows()
          .map(
            (row) =>
              `${row.cells[0].textContent.trim()}:${row.cells[1].textContent.trim()}`,
          )
          .join("|") === "Bob:Global|Bobby:#a|Managed Bob:#managed",
        "summary lists explicit names and excludes inherited room values",
      );
      check(
        getComputedStyle(tests.querySelector(".displayname-records thead"))
          .position === "absolute",
        "column names are available to screen readers without visible headings",
      );
      check(
        [...tests.querySelectorAll(".displayname-record-remove")].every(
          (button) => button.disabled && button.closest("[inert]"),
        ),
        "removal is exposed only while editing",
      );
      tests
        .querySelector('[aria-controls="account-displayname-editor"]')
        .click();
      await until(() => tests.querySelector(".displayname-record-remove"));
      const removeRoom = () =>
        tests.querySelector('[aria-label="Remove display name at #a"]');
      check(
        tests.querySelector('[aria-label="Remove display name at #managed"]')
          .disabled,
        "room-managed records cannot be removed without permission",
      );
      for (const width of [1100, 360]) {
        tests.style.width = `${width}px`;
        for (const row of rows()) {
          check(
            row.getBoundingClientRect().right <=
              tests.getBoundingClientRect().right + 1,
            `records fit at ${width}px`,
          );
          check(
            row.querySelector("button").getBoundingClientRect().left >=
              row
                .querySelector(".displayname-record-scope")
                .getBoundingClientRect().right,
            "remove actions do not overlap names",
          );
        }
      }
      tests.style.width = "";
      removeRoom().click();
      await until(() => tests.querySelector('[role="alert"]'));
      await until(() => !removeRoom().disabled);
      check(
        requests[0].value === null && requests[0].room === "a-id",
        "removal targets only the selected scope",
      );
      check(
        rows().length === 3 && tests.querySelector("#account-displayname"),
        "failed removal preserves records and the editor",
      );
      reject = false;
      removeRoom().click();
      await until(() => !removeRoom());
      const removeGlobal = () =>
        tests.querySelector('[aria-label="Remove display name at Global"]');
      await until(() => !removeGlobal().disabled);
      check(
        rows().some(
          (row) =>
            row.cells[0].textContent === "Bob" &&
            row.cells[1].textContent === "Global",
        ) &&
          rows().some(
            (row) =>
              row.cells[0].textContent === "Managed Bob" &&
              row.cells[1].textContent === "#managed",
          ),
        "removing a room leaves the global and other room records intact",
      );
      removeGlobal().click();
      await until(() => !removeGlobal());
      check(
        requests.at(-1).value === null && requests.at(-1).room === undefined,
        "global removal does not target a room",
      );
      props = {
        ...props,
        state: {
          ...props.state,
          rooms: props.state.rooms.map((room) => ({
            ...room,
            display_names: {},
          })),
        },
      };
      render(h(AccountEditor, props), tests);
      await until(() => tests.textContent.includes("Display name is unset."));
      await until(() => rows().length === 0);
      check(
        !tests.querySelector("table"),
        "unset summary replaces the records table",
      );
    } finally {
      tests.style.width = "";
      window.fetch = originalFetch;
    }
  });
}
