import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import * as media from "../../src/features/conversation/mediaController.ts";
import { LoginServerSettings } from "../../src/components/LoginServerSettings.tsx";
import { libraryRegressions } from "./library.mjs";
import { savedServerUrl, saveServerUrl } from "../../src/api/server.ts";
import { UserCards } from "../../src/components/UserCard.tsx";
import { UserCardTrigger } from "../../src/components/UserCardTrigger.tsx";
import { AppearanceSettings } from "../../src/components/settings/AppearanceSettings.tsx";
import {
  connectPreferences,
  disconnectPreferences,
  receivePreferences,
  preferenceValue,
  flushPreferences,
} from "../../src/features/preferences/account.ts";
import {
  useBotStatus,
  useChatPreferences,
} from "../../src/hooks/useChatPreferences.ts";
import { useTheme } from "../../src/hooks/useTheme.ts";
import { useExternalAvatars } from "../../src/hooks/useExternalAvatars.ts";
import { h, render } from "preact";
import { useAppViewport } from "../../src/hooks/useAppViewport.ts";
import { useHistory } from "../../src/hooks/useHistory.ts";
import {
  mobileLayout,
  prefersManualTextInput,
  trackFocusInput,
} from "../../src/features/preferences/inputFocus.ts";
import { useSettingsMotion } from "../../src/hooks/useSettingsMotion.ts";
import { useReadTracking } from "../../src/hooks/useReadTracking.ts";
import { useHistoryNoticeMotion } from "../../src/hooks/useHistoryNoticeMotion.ts";
import { useHistoryPaging } from "../../src/hooks/useHistoryPaging.ts";
import { useCommands } from "../../src/hooks/useCommands.ts";
import { MediaCache } from "../../src/features/conversation/mediaCache.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { ManagedAttachment } from "../../src/components/ManagedAttachment.tsx";
import { CollapsibleMessage } from "../../src/components/CollapsibleMessage.tsx";
import { MessageList } from "../../src/components/MessageList.tsx";
import { ConsoleMessage } from "../../src/components/ConsoleMessage.tsx";
import { Avatar } from "../../src/components/Avatar.tsx";
import { ExternalImage } from "../../src/components/ExternalImage.tsx";
import { Composer } from "../../src/components/Composer.tsx";
import { useComposerResize } from "../../src/hooks/useComposerResize.ts";
import { useRef, useState } from "preact/hooks";
import { useCommandComposer } from "../../src/hooks/useCommandComposer.ts";
import { Chat } from "../../src/components/Chat.tsx";
import { Login } from "../../src/components/Login.tsx";
import { Settings } from "../../src/components/Settings.tsx";
import { MarkdownContent } from "../../src/components/MarkdownContent.tsx";
import { ConsoleOutput } from "../../src/components/ConsoleOutput.tsx";
import { markdownNodes } from "../../src/features/conversation/markdown.ts";
import { messageDate } from "../../src/features/conversation/messages.ts";
import { api, ApiError } from "../../src/api/client.ts";
import {
  defaultSeeds,
  contrast,
} from "../../src/features/preferences/palette.ts";
import { applyAppearance } from "../../src/features/preferences/appearance.ts";
import "../../src/style.css";

const tests = document.querySelector("#tests");
const results = [];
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function until(predicate, detail = () => "") {
  const end = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > end)
      throw new Error(
        `Timed out waiting for browser state ${predicate.toString()} ${detail()}`,
      );
    await sleep(10);
  }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function probe(hook) {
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
async function test(name, run) {
  if (testFilter && !name.includes(testFilter)) return;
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
const serverSettingsFocus = () =>
  tests.querySelector(
    prefersManualTextInput() ? ".login-server-card" : "#login-server-url",
  ) === document.activeElement;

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
          "section",
          { class: "conversation" },
          h("header", { class: "chat-header" }, "Room"),
          h("div", { class: "message-list" }, "Messages"),
          h("div", { class: "composer-area" }, h("textarea")),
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

await test("login branding uses black in light mode and theme ink in dark mode", async () => {
  const root = document.documentElement;
  const originalTheme = root.getAttribute("data-theme");
  try {
    root.dataset.theme = "light";
    render(h(Login, { initialError: "", onLogin() {} }), tests);
    const brand = tests.querySelector(".login-top .brand");
    const mark = brand.querySelector(".brand-mark");
    await until(() => mark.getBBox().width > 0);
    check(
      getComputedStyle(brand).color === "rgb(0, 0, 0)" &&
        getComputedStyle(mark).color === "rgb(0, 0, 0)",
      "the login wordmark and SVG outline use true black",
    );
    root.dataset.theme = "dark";
    check(
      getComputedStyle(brand).color === "rgb(250, 250, 250)" &&
        getComputedStyle(mark).color === getComputedStyle(brand).color,
      "the logo and wordmark use the dark theme foreground",
    );
  } finally {
    if (originalTheme === null) root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", originalTheme);
  }
});

await test("invite registration checks confirmation and returns to sign in", async () => {
  const original = api.register;
  const calls = [];
  api.register = async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw new Error("Invite unavailable.");
    return { ok: true };
  };
  try {
    render(h(Login, { initialError: "", onLogin() {} }), tests);
    const signIn = tests.querySelector(".login-card .primary");
    const register = tests.querySelector(".login-switch");
    check(signIn.nextElementSibling === register, "Register follows Sign in");
    register.click();
    await until(() => tests.querySelector("#register-invite"));
    tests.querySelector("#register-invite").value = "example-code";
    tests.querySelector("#register-username").value = "alice";
    tests.querySelector("#register-password").value = "new-password";
    const confirmation = tests.querySelector("#register-confirmation");
    confirmation.value = "different-password";
    tests.querySelector("form").requestSubmit();
    await until(() => tests.querySelector("[role=alert]"));
    check(calls.length === 0, "Mismatched confirmation never submits");
    check(
      tests.querySelector("[role=alert]").textContent ===
        "Passwords do not match.",
      "Mismatch is visible",
    );

    confirmation.value = "new-password";
    tests.querySelector("form").requestSubmit();
    await until(
      () =>
        tests.querySelector("[role=alert]")?.textContent ===
        "Invite unavailable.",
    );
    check(
      tests.querySelector("#register-invite").value === "example-code",
      "Failed registration keeps the form available",
    );
    tests.querySelector("form").requestSubmit();
    await until(() => tests.querySelector("#username"));
    check(
      JSON.stringify(calls.at(-1)) ===
        JSON.stringify(["alice", "new-password", "example-code"]),
      "User credentials and invite are submitted",
    );
    check(
      tests.querySelector("#username").value === "alice",
      "Sign in is prefilled",
    );
    check(tests.querySelector("#password").value === "", "Password is cleared");
    check(tests.querySelector("[role=status]"), "Success is visible");
  } finally {
    api.register = original;
    render(null, tests);
  }
});

await test("login server settings animate from the gear and persist only on Save", async () => {
  const original = savedServerUrl();
  let selected;
  try {
    render(
      h(LoginServerSettings, {
        disabled: false,
        onSave: (url) => {
          selected = url;
        },
      }),
      tests,
    );
    const gear = tests.querySelector(".login-server-trigger");
    gear.click();
    await until(serverSettingsFocus);
    let input = tests.querySelector("#login-server-url");
    check(input.value === original, "shows saved server URL");
    const card = tests.querySelector(".login-server-card");
    const rect = card.getBoundingClientRect();
    const gearRect = gear.getBoundingClientRect();
    await sleep(180);
    const origin = getComputedStyle(card)
      .transformOrigin.split(" ")
      .map(parseFloat);
    const settled = card.getBoundingClientRect();
    check(
      Math.abs(
        settled.left + origin[0] - (gearRect.left + gearRect.width / 2),
      ) < 2,
      "animation originates at the gear horizontally",
    );
    check(
      Math.abs(settled.top + origin[1] - (gearRect.top + gearRect.height / 2)) <
        2,
      "animation originates at the gear vertically",
    );
    check(
      rect.width > 0 && settled.right <= innerWidth && settled.left >= 0,
      "card fits viewport",
    );
    input.value = "discard.example.com";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(30);
    [...tests.querySelectorAll("button")]
      .find((button) => button.textContent === "Cancel")
      .click();
    await until(() => !tests.querySelector(".login-server-card"));
    check(
      selected === undefined && savedServerUrl() === original,
      "Cancel keeps saved server",
    );
    gear.click();
    await until(serverSettingsFocus);
    input = tests.querySelector("#login-server-url");
    check(input.value === original, "discarded draft is not restored");
    input.value = "ftp://invalid.example.com";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(30);
    tests
      .querySelector("form")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => tests.querySelector('[role="alert"]'));
    check(savedServerUrl() === original, "invalid URLs are not saved");
    input.value = "chat.example.com/server";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(30);
    tests
      .querySelector("form")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => selected);
    check(
      selected === "https://chat.example.com/server/",
      "Save normalizes scheme and prefix",
    );
    await until(() => !tests.querySelector(".login-server-card"));
    gear.click();
    await until(serverSettingsFocus);
    check(
      tests.querySelector("#login-server-url").value === selected,
      "reopening shows saved URL",
    );
    tests.querySelector("#login-server-url").dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => !tests.querySelector(".login-server-card"));
    check(document.activeElement === gear, "Escape returns focus to gear");
  } finally {
    saveServerUrl(original);
  }
});

await test("settings panels stay within the iOS keyboard viewport", async () => {
  const root = document.documentElement.style;
  const iosWebKit = CSS.supports("-webkit-touch-callout", "none");
  const compact = matchMedia(mobileLayout).matches;
  const height = Math.min(380, innerHeight - 100);
  const top = 55;
  render(
    h(
      "div",
      null,
      h(LoginServerSettings, { disabled: false, onSave() {} }),
      h("dialog", { class: "settings-dialog" }, "Settings"),
      h("div", { class: "reply-composer" }, h("button", null, "Cancel reply")),
    ),
    tests,
  );
  const gear = tests.querySelector(".login-server-trigger");
  const settings = tests.querySelector(".settings-dialog");
  const bounds = (element) => element.getBoundingClientRect();
  gear.click();
  await until(serverSettingsFocus);
  const card = tests.querySelector(".login-server-card");
  await sleep(180);
  const originalCard = bounds(card);
  try {
    root.setProperty("--app-height", `${height}px`);
    root.setProperty("--app-top", `${top}px`);
    const actions = tests.querySelector(".login-server-actions");
    if (iosWebKit) {
      check(
        bounds(card).top >= top && bounds(gear).bottom <= top + height,
        "the login server settings and gear fit above the keyboard",
      );
      check(
        [...actions.querySelectorAll("button")].every(
          (button) => bounds(button).height >= 44,
        ) &&
          bounds(tests.querySelector(".reply-composer > button")).width >= 44,
        "the server settings actions and Cancel Reply have larger touch targets",
      );
    } else {
      check(
        bounds(card).top === originalCard.top &&
          bounds(card).bottom === originalCard.bottom,
        "other engines retain the existing login card position",
      );
    }

    settings.showModal();
    if (iosWebKit || compact) {
      check(
        bounds(settings).top >= top && bounds(settings).bottom <= top + height,
        "the Settings dialog fits the visible viewport",
      );
    } else {
      check(
        bounds(settings).height > height,
        "wide Settings in other engines retains layout viewport sizing",
      );
    }
  } finally {
    settings.close();
    root.removeProperty("--app-height");
    root.removeProperty("--app-top");
  }
  check(
    Math.abs(bounds(card).bottom - originalCard.bottom) < 1,
    "dismissing the keyboard restores the card position",
  );
});

await test("login server settings shrink visibly back to the gear on every dismissal", async () => {
  const play = Animation.prototype.play;
  let exit;
  Animation.prototype.play = function () {
    const effect = this.effect;
    if (
      effect instanceof KeyframeEffect &&
      effect.target?.classList.contains("login-server-card") &&
      effect.getKeyframes()[0]?.transform === "scale(1)"
    ) {
      exit = this;
      this.pause();
      this.currentTime = 0;
      return;
    }
    return play.call(this);
  };
  try {
    render(h(LoginServerSettings, { disabled: false, onSave() {} }), tests);
    const gear = tests.querySelector(".login-server-trigger");
    for (const dismissal of ["gear", "cancel", "escape", "outside"]) {
      exit = undefined;
      gear.click();
      await until(serverSettingsFocus);
      await sleep(180);
      const card = tests.querySelector(".login-server-card");
      const before = card.getBoundingClientRect();
      if (dismissal === "gear") gear.click();
      else if (dismissal === "cancel")
        [...card.querySelectorAll("button")]
          .find((button) => button.textContent === "Cancel")
          .click();
      else if (dismissal === "escape")
        card.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      else
        document.body.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true }),
        );
      await until(() => exit);
      const closing = exit.effect.target;
      const start = closing.getBoundingClientRect();
      const origin = getComputedStyle(closing)
        .transformOrigin.split(" ")
        .map(parseFloat);
      const anchor = gear.getBoundingClientRect();
      check(
        closing.isConnected && closing.querySelector("input"),
        `${dismissal}: card remains visible for exit`,
      );
      check(
        Math.abs(start.top - before.top) < 2 &&
          Math.abs(start.left - before.left) < 2,
        `${dismissal}: closing does not jump when its parent collapses`,
      );
      check(
        Math.abs(start.left + origin[0] - (anchor.left + anchor.width / 2)) <
          2 &&
          Math.abs(start.top + origin[1] - (anchor.top + anchor.height / 2)) <
            2,
        `${dismissal}: exit shrinks toward the gear`,
      );
      exit.currentTime = 60;
      check(
        Number(getComputedStyle(closing).opacity) > 0 &&
          Number(getComputedStyle(closing).opacity) < 1,
        `${dismissal}: card fades during exit`,
      );
      play.call(exit);
      await until(() => !tests.querySelector(".login-server-card"));
    }
  } finally {
    Animation.prototype.play = play;
  }
});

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
  const messageButton = card.querySelector(".primary").getBoundingClientRect();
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
      check(animation.playbackRate < 0, "dismissal reverses the visible card");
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
      card.querySelector(".user-card-presence")?.getAttribute("aria-label") ===
        "Online",
      "online presence is accessible",
    );
    card.querySelector(".user-card-username").click();
    await until(
      () => card.querySelector(".user-card-username").textContent === "Copied",
    );
    check(copied === "@alice", "copy includes the username prefix");
    card.querySelector(".primary").click();
    await until(() => !document.querySelector(".user-card"));
    check(recipient === "alice", "own card opens a chat with the current user");
    peer.click();
    await until(() => document.querySelector(".user-card"));
    card = document.querySelector(".user-card");
    check(
      !card.querySelector(".user-card-self") && card.querySelector(".primary"),
      "peer card keeps Message and has no You label",
    );
    check(
      card.querySelector(".user-card-presence")?.getAttribute("aria-label") ===
        "Offline",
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
    getComputedStyle(tests.querySelector(".avatar-trigger")).display === "none",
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
await test("system metrics sections expand independently while keeping rates visible", async () => {
  for (const command of ["/system metrics", "/sudo /system metrics"]) {
    render(
      h(ConsoleOutput, {
        entry: {
          command,
          result:
            "# System metrics\n\n- History page hit rate: **84.86%**\n\n## History and unread caches\n\n| Metric | Value |\n| --- | ---: |\n| hits | 4752 |\n\n## Snapshot cache\n\n| Metric | Value |\n| --- | ---: |\n| hits | 10 |\n\n## Client metrics\n\n### First events\n\n| Milestone | Samples | Median bound | p95 bound |\n| --- | --- | --- | --- |\n| First chat display | 15 | ≤ 250 ms | ≤ 1 s |",
          error: false,
        },
      }),
      tests,
    );
    await until(() => tests.querySelectorAll("details").length === 3);
    const sections = [...tests.querySelectorAll("details")];
    check(
      sections.every((section) => !section.open),
      "Metrics sections start collapsed",
    );
    check(
      tests.querySelector("strong").getBoundingClientRect().height > 0,
      "Hit rate is visible",
    );
    const summary = sections[0].querySelector("summary");
    summary.click();
    check(
      sections[0].open && !sections[1].open,
      "Each section opens independently",
    );
    check(
      sections[0].querySelector("table").getBoundingClientRect().height > 0,
      "Expanded section displays its table",
    );
    summary.click();
    check(!sections[0].open, "Section closes again");
    summary.focus();
    check(
      document.activeElement === summary,
      "Native summary is keyboard focusable",
    );
    const client = sections[2];
    client.querySelector("summary").click();
    check(
      client.open &&
        client.querySelector("h3").textContent === "First events" &&
        client
          .querySelector("table")
          .textContent.includes("First chat display"),
      "Client metrics display readable headings and timings inside their section",
    );
    render(null, tests);
  }
});

await test("plain text system metrics copy the complete report", async () => {
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const report = `System metrics\n\n${"counter: 42\n".repeat(500)}Final counter: 99\n`;
  const copied = [];
  let deny = false;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(text) {
        if (deny) throw new DOMException("Clipboard denied", "NotAllowedError");
        copied.push(text);
      },
    },
  });
  try {
    for (const command of [
      "/system metrics --txt",
      "/sudo /system metrics --txt",
    ]) {
      render(
        h(ConsoleOutput, {
          entry: {
            command,
            result: `\`\`\`text\n${report}\`\`\``,
            error: false,
          },
        }),
        tests,
      );
      await until(() => tests.querySelector(".metrics-code-actions button"));
      const button = tests.querySelector(".metrics-code-actions button");
      const block = tests.querySelector("pre");
      const status = tests.querySelector('[role="status"]');
      check(
        button.getBoundingClientRect().top >=
          block.getBoundingClientRect().bottom,
        "Copy button sits below the full code block",
      );
      deny = false;
      button.click();
      await until(() => status.textContent === "Copied");
      check(
        copied.pop() === report,
        "The full report is copied with its line breaks",
      );
      check(
        copied.length === 0,
        "Each activation writes to the clipboard once",
      );
      deny = true;
      button.click();
      await until(() => status.textContent === "Couldn’t copy");
      render(null, tests);
    }
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete navigator.clipboard;
  }
});

const message = (sequence) => ({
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
const empty = {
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
    direct: Array.from({ length: through }, (_, index) => incoming(index + 1)),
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
    check(values.notifications_muted === "true", "mute is saved on the server");
    socket.receive({ ...notice, id: "after-mute" });
    await until(
      () => tests.querySelector(".unread-badge")?.textContent === "2",
    );
    check(shown.length === 1, "a muted bell silences the next DM");

    if (!tests.querySelector('[aria-label="Settings"]'))
      tests.querySelector('[aria-label="Open navigation"]').click();
    await until(() => tests.querySelector('[aria-label="Settings"]'));
    tests.querySelector('[aria-label="Settings"]').click();
    await until(() => tests.querySelector('[data-section="notifications"]'));
    tests.querySelector('[data-section="notifications"]').click();
    const panel = () =>
      tests.querySelector('.settings-content[aria-label="Notifications"]');
    await until(() => panel()?.textContent.includes("disabled on this server"));
    check(
      panel().querySelectorAll(".notification-device button").length === 1 &&
        panel().querySelector(".notification-device .primary")?.textContent ===
          "Install",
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
    tests.querySelector('[aria-label="Close settings"]').click();
    await until(() => !tests.querySelector(".settings-dialog[open]"));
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

await test("real Preact clears cancelled loading when switching to cached history", async () => {
  const tail = [message(1)];
  const state = {
    ...empty,
    rooms: [
      { name: "a", id: "a-id", messages: [] },
      { name: "b", id: "b-id", messages: tail },
    ],
    unread: {
      a: { revision: 1, through: 100, oldest: 1 },
      b: { revision: 1, through: 1, oldest: 1 },
    },
  };
  let selected = "a",
    cancelled = false;
  api.history = (_view, signal) =>
    new Promise((_, reject) =>
      signal.addEventListener(
        "abort",
        () => {
          cancelled = true;
          reject(signal.reason);
        },
        { once: true },
      ),
    );
  const currentState = { current: state },
    ledger = { current: { sequence: 0, messages: new Map() } },
    bottom = { current: true },
    timeline = { current: null };
  const p = probe(() =>
    useHistory(
      state,
      selected,
      state.rooms.find((room) => room.name === selected).messages,
      currentState,
      ledger,
      timeline,
      bottom,
    ),
  );
  try {
    p.update();
    await until(() => p.current?.loading);
    selected = "b";
    p.update();
    await until(
      () => cancelled && p.current?.historyReady && !p.current.loading,
    );
    check(p.current.messages[0].id === "m-1", "cached history is visible");
  } finally {
    p.close();
  }
});

await test("slow read acknowledgements drain the latest conversation without another scroll", async () => {
  const pending = deferred(),
    reads = [];
  api.read = (view, through) => {
    reads.push([view, through]);
    return reads.length === 1 ? pending.promise : Promise.resolve({ ok: true });
  };
  const viewport = document.createElement("section");
  viewport.style.cssText =
    "position:fixed;top:0;left:0;width:300px;height:200px;overflow:auto";
  const row = document.createElement("article");
  row.style.height = "40px";
  row.dataset.sequence = "10";
  viewport.append(row);
  tests.append(viewport);
  const focus = document.hasFocus;
  document.hasFocus = () => true;
  const context = {
    selected: "a",
    conversationId: "a-id",
    unread: { first: null },
    messages: [message(10)],
    historyReady: true,
    output: [],
    settingsOpen: false,
    conversationListOpen: false,
    status: "online",
    loadSequence() {},
    virtualTimeline: { current: null },
    atBottom: { current: true },
    historyElement: { current: viewport },
  };
  const p = probe(() => useReadTracking(context));
  try {
    p.update();
    await until(() => reads.length === 1);
    context.selected = "b";
    context.conversationId = "b-id";
    context.messages = [message(20)];
    row.dataset.sequence = "20";
    p.update();
    await sleep(350);
    pending.resolve({ ok: true });
    await until(() => reads.length === 2);
    check(
      reads[1][0] === "b" && reads[1][1] === 20,
      "new view must be acknowledged after old request completes",
    );
  } finally {
    pending.resolve({ ok: true });
    p.close();
    document.hasFocus = focus;
  }
});

await test("command owners preserve drafts across delayed acknowledgements and failed sends", async () => {
  api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
  const frames = [];
  const socket = {
    current: {
      readyState: WebSocket.OPEN,
      send(raw) {
        frames.push(JSON.parse(raw));
      },
    },
  };
  const state = {
    ...empty,
    permissions: ["w:message.create"],
    rooms: [
      {
        name: "team",
        id: "team-id",
        members: ["alice"],
        messages: [],
        permissions: ["w:message.create"],
        commands: [],
      },
    ],
  };
  const input = document.createElement("textarea");
  tests.append(input);
  const context = {
    botCommands: [],
    selected: "team",
    direct: false,
    peer: null,
    state,
    room: state.rooms[0],
    socket,
    currentState: { current: state },
    input: { current: input },
    desiredRoom: { current: null },
    setSelected() {},
    append() {
      return "local";
    },
    complete() {},
    clearView() {},
    logout() {},
  };
  const p = probe(() => useCommands(context));
  try {
    p.update();
    p.current.edit("first");
    await until(() => p.current.draft === "first");
    p.current.send(new Event("submit"));
    await until(() => frames.length === 1 && p.current.outgoing.length === 1);
    p.current.edit("new draft");
    await until(() => p.current.draft === "new draft");
    p.current.receive({ kind: "notice", id: frames[0].id, text: "sent" });
    await until(() => p.current.outgoing.length === 0);
    check(
      p.current.draft === "new draft",
      "old confirmation cannot clear a newer draft",
    );
    p.current.send(new Event("submit"));
    await until(() => frames.length === 2 && p.current.outgoing.length === 1);
    p.current.disconnect();
    await until(() => p.current.outgoing[0]?.error);
    p.current.restoreOutgoing(p.current.outgoing[0].key);
    await until(
      () => p.current.draft === "new draft" && p.current.outgoing.length === 0,
    );
    p.current.edit("/markdown invalid");
    await until(() => p.current.draft === "/markdown invalid");
    p.current.send(new Event("submit"));
    await sleep(50);
    check(
      p.current.draft === "/markdown invalid",
      "invalid local preferences keep their draft for correction",
    );
  } finally {
    p.close();
  }
});

await test("settings panel switches clear credentials and ignore late account results", async () => {
  const pending = deferred(),
    commands = [];
  const originalTitle = document.title;
  const savedTitle = localStorage.getItem("commonroom-page-title");
  const state = {
    ...empty,
    account_access: {
      id: "alice-id",
      commands: [{ name: "/user" }],
      permissions: ["w:account.rename.own", "w:account.password.own"],
    },
  };
  const props = {
    state,
    pending: false,
    onAccountCommand(text) {
      commands.push(text);
      return pending.promise;
    },
    aliases: {},
    onSaveAlias() {},
    onRemoveAlias() {},
    fonts: { chat: 16, ui: 14 },
    theme: "light",
    seeds: defaultSeeds,
    markdown: false,
    onMarkdownChange() {},
    latex: false,
    onLatexChange() {},
    allowHtml: false,
    onAllowHtmlChange() {},
    onChange() {},
    onThemeChange() {},
    onSeedsChange() {},
    onClose() {},
  };
  function click(text) {
    const button = [...tests.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === text,
    );
    check(button, `missing ${text} button`);
    button.click();
  }
  function type(id, value) {
    const input = tests.querySelector(`#${id}`);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function SettingsCase() {
    const [screen, setScreen] = useState("index");
    return h(Settings, {
      ...props,
      screen,
      onSection: setScreen,
      onBack: () => setScreen("index"),
    });
  }
  async function openSection(text) {
    const back = tests.querySelector(".settings-back");
    if (back) {
      back.click();
      await until(() => !tests.querySelector(".settings-back"));
    }
    click(text);
  }
  render(h(SettingsCase), tests);
  try {
    await until(() => tests.querySelector("dialog")?.open);
    await openSection("Security");
    await until(() => tests.querySelector("#markdown-html-description"));
    click("Change");
    await until(() => tests.querySelector("#account-old-password"));
    type("account-old-password", "old");
    type("account-new-password", "new");
    type("account-confirm-password", "new");
    await sleep(30);
    tests
      .querySelector("#account-password-editor")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => commands.length === 1);
    await openSection("Appearance");
    await until(() => tests.querySelector("#chat-font-size"));
    pending.resolve({
      kind: "notice",
      id: 1,
      text: "secret operation completed",
    });
    await sleep(50);
    await openSection("Security");
    await until(() => tests.querySelector("#markdown-html-description"));
    check(
      !tests.textContent.includes("secret operation completed"),
      "late results cannot enter a replacement panel",
    );
    click("Change");
    await until(() => tests.querySelector("#account-old-password"));
    check(
      [...tests.querySelectorAll('input[type="password"]')].every(
        (input) => input.value === "",
      ),
      "credentials must clear when leaving security",
    );
    click("Account");
    await until(
      () =>
        tests.querySelector(".account-setting-detail strong")?.textContent ===
        "Username",
    );
    click("Edit");
    await until(() => tests.querySelector("#account-name"));
    click("Appearance");
    await until(() => tests.querySelector("#chat-font-size"));
    click("Account");
    await until(
      () =>
        tests.querySelector(".account-setting-detail strong")?.textContent ===
        "Username",
    );
    check(
      !tests.querySelector("#account-name"),
      "account editor closes on tab changes",
    );
    await openSection("Preferences");
    await until(() => tests.querySelector("#page-title"));
    type("page-title", "  My chat tab  ");
    click("Save title");
    await until(() => document.title === "My chat tab");
    await openSection("Appearance");
    await until(() => !tests.querySelector("#page-title"));
    await openSection("Preferences");
    await until(
      () => tests.querySelector("#page-title")?.value === "My chat tab",
    );
    type("page-title", "   ");
    click("Save title");
    await until(() => document.title === "CommonRoom");
  } finally {
    document.title = originalTitle;
    if (savedTitle === null) localStorage.removeItem("commonroom-page-title");
    else localStorage.setItem("commonroom-page-title", savedTitle);
    pending.resolve({ kind: "notice", id: 1, text: "done" });
    render(null, tests);
  }
});

await test("real CacheStorage shares fills and rechecks access", async () => {
  await caches.delete("commonroom-media");
  const url = new URL(
    "api/media/d5cd8a44-d8b7-4c63-91fe-3cc63f106178/file",
    location.origin,
  );
  let downloads = 0,
    authorizations = 0,
    denied = false;
  const work = [];
  const media = new MediaCache(caches, async (address, options) => {
    if (String(address).endsWith("/resolve")) {
      authorizations++;
      return mediaResolution(address, options, {}, denied ? 403 : 200);
    }
    downloads++;
    await sleep(100);
    return new Response("abcdef", { headers: { "Content-Length": "6" } });
  });
  try {
    const responses = await Promise.all(
      Array.from({ length: 16 }, () =>
        media.respond(new Request(url), url, (promise) => work.push(promise)),
      ),
    );
    const texts = await Promise.all(
      responses.map((response) => response.text()),
    );
    await Promise.all(work);
    check(
      texts.every((text) => text === "abcdef"),
      "every concurrent caller receives the complete bytes",
    );
    check(
      downloads === 1 && authorizations === 1,
      `expected one download/check, got ${downloads}/${authorizations}`,
    );
    const stored = await caches.open("commonroom-media");
    await stored.put(url, new Response("broken"));
    check(
      (await (
        await media.respond(new Request(url), url, (promise) =>
          work.push(promise),
        )
      ).text()) === "abcdef",
      "incompatible stored bytes are replaced from the network",
    );
    await Promise.all(work);
    const reloaded = new MediaCache(caches, async (address, options) =>
      mediaResolution(address, options),
    );
    check(
      (await (
        await reloaded.respond(new Request(url), url, (promise) =>
          work.push(promise),
        )
      ).text()) === "abcdef" && downloads === 2,
      "the replacement survives worker recreation without another download",
    );
    await Promise.all(work);
    denied = true;
    media.invalidate();
    check(
      (
        await media.respond(new Request(url), url, (promise) =>
          work.push(promise),
        )
      ).status === 403,
      "cached bytes remain inaccessible after revocation",
    );
  } finally {
    await caches.delete("commonroom-media");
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

await test("single emoji messages render large in plain text and Markdown", async () => {
  function draw(text, markdown) {
    render(
      h(ConsoleMessage, {
        message: { ...message(1), text, markdown },
        self: "alice",
        date: messageDate(1),
        grouped: true,
        onExpandedChange() {},
      }),
      tests,
    );
  }
  draw("1️⃣", false);
  const body = tests.querySelector(".message-body");
  const regularSize = parseFloat(getComputedStyle(body).fontSize);
  for (const [emoji, markdown] of [
    ["1️⃣", false],
    ["👩🏽‍💻", true],
  ]) {
    draw(emoji, markdown);
    const large = body.querySelector(".message-single-emoji");
    check(large?.textContent === emoji, "the full emoji stays selectable");
    check(
      parseFloat(getComputedStyle(large).fontSize) === 3 * regularSize,
      "a single emoji renders at three times the chat font size",
    );
  }
  for (const [text, markdown] of [
    ["😀😀", false],
    ["Hi 😀", true],
  ]) {
    draw(text, markdown);
    check(
      !body.querySelector(".message-single-emoji"),
      "messages with extra content use the regular text size",
    );
  }
});

await test("message actions support a touch hold and preserve desktop buttons", async () => {
  let action;
  render(
    h(ConsoleMessage, {
      message: message(1),
      self: "alice",
      date: messageDate(1),
      grouped: true,
      canReply: true,
      canEdit: true,
      canDelete: true,
      canReact: true,
      onReact: (_message, value) => {
        action = value;
      },
      onReply: () => {
        action = "reply";
      },
      onDelete: () => {
        action = "delete";
      },
      onExpandedChange() {},
    }),
    tests,
  );
  const inline = tests.querySelector(".message-inline-action");
  const trigger = tests.querySelector(".message-action-trigger");
  const touch = matchMedia("(hover: none) and (pointer: coarse)").matches;
  if (!touch) {
    check(
      getComputedStyle(trigger).display === "none",
      "desktop retains inline actions",
    );
    inline.click();
    check(action === "reply", "desktop Reply uses the existing action");
    tests.querySelector(".message-actions summary").click();
    await until(() => tests.querySelector(".message-actions details").open);
    tests
      .querySelector('.reaction-choices [aria-label="Add reaction 👍"]')
      .click();
    check(action === "👍", "desktop Add reaction stays available");
  } else {
    check(
      getComputedStyle(tests.querySelector(".message-actions")).display ===
        "none" && getComputedStyle(trigger).clipPath !== "none",
      "touch hides the inline action row and keeps the keyboard trigger offscreen",
    );
  }
  const body = tests.querySelector(".message-body");
  const row = body.closest(".chat-message");
  if (touch) {
    check(
      getComputedStyle(row).userSelect === "none" &&
        getComputedStyle(row.querySelector(".continuation-time"))
          .webkitUserSelect === "none",
      "the whole message hold surface blocks native selection before touch-down",
    );
    const link = document.createElement("a");
    const code = document.createElement("code");
    link.href = "#";
    body.append(link, code);
    check(
      getComputedStyle(link).userSelect === "text" &&
        getComputedStyle(code).userSelect === "text",
      "links and code retain native text selection inside the hold surface",
    );
    link.remove();
    code.remove();
  }
  const menu = () => document.querySelector(".message-action-menu");
  const pointer = (type, clientY = innerHeight - 10) =>
    body.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        pointerId: 1,
        isPrimary: true,
        clientX: innerWidth - 6,
        clientY,
      }),
    );
  pointer("pointerdown");
  const highlighted = () =>
    getComputedStyle(row).backgroundColor !== "rgba(0, 0, 0, 0)";
  check(!highlighted(), "touch-down does not highlight a row while scrolling");
  const mouseMenu = new PointerEvent("contextmenu", {
    pointerType: "mouse",
    bubbles: true,
    cancelable: true,
  });
  body.dispatchEvent(mouseMenu);
  check(
    !mouseMenu.defaultPrevented,
    "a real mouse keeps its context menu on touch-capable layouts",
  );
  pointer("pointermove", innerHeight - 50);
  check(!highlighted(), "scroll movement clears the pressed highlight");
  pointer("pointerup");
  await sleep(520);
  check(!menu(), "scroll movement cancels a hold");
  const hold = async () => {
    pointer("pointerdown");
    await until(menu);
    check(highlighted(), "a deliberate hold highlights the row");
    pointer("pointerup");
    check(highlighted(), "the highlight persists after releasing the hold");
  };
  const widget = document.createElement("button");
  widget.textContent = "Test widget";
  body.append(widget);
  const widgetPointer = (type) =>
    widget.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        isPrimary: true,
        pointerId: 2,
      }),
    );
  widgetPointer("pointerdown");
  check(
    !widget.hasAttribute("data-touch-held"),
    "touch-down leaves the widget unhighlighted",
  );
  window.dispatchEvent(new Event("scroll"));
  await sleep(520);
  check(
    !widget.hasAttribute("data-touch-held"),
    "native scrolling cancels widget holds",
  );
  widgetPointer("pointerdown");
  await until(() => widget.hasAttribute("data-touch-held"));
  check(
    !menu() && !highlighted(),
    "holding a widget highlights only that widget",
  );
  widgetPointer("pointercancel");
  check(
    !widget.hasAttribute("data-touch-held"),
    "pointer cancellation clears widget feedback",
  );
  widget.remove();
  if (touch) {
    const link = document.createElement("a");
    link.href = "#image-link";
    const image = document.createElement("img");
    image.className = "message-image";
    image.width = 32;
    image.height = 24;
    body.append(image);
    check(
      getComputedStyle(trigger).clipPath === "none",
      "an unlinked image exposes a visible message actions button",
    );
    const context = () =>
      new PointerEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        pointerType: "touch",
      });
    const normalLinkMenu = context();
    body.append(link);
    link.dispatchEvent(normalLinkMenu);
    check(
      !normalLinkMenu.defaultPrevented,
      "ordinary links retain the browser context menu",
    );
    link.append(image);
    const imageMenu = context();
    image.dispatchEvent(imageMenu);
    check(
      imageMenu.defaultPrevented &&
        getComputedStyle(link).userSelect === "none",
      "the app takes ownership of a linked image hold",
    );
    const imagePointer = (type) =>
      image.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "touch",
          pointerId: 3,
          isPrimary: true,
          clientX: 100,
          clientY: 100,
        }),
      );
    imagePointer("pointerdown");
    await until(menu);
    imagePointer("pointerup");
    link.focus();
    const releaseClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      detail: 1,
    });
    link.dispatchEvent(releaseClick);
    window.visualViewport?.dispatchEvent(new Event("scroll"));
    check(
      releaseClick.defaultPrevented && menu(),
      "release and visual viewport movement leave the image menu open",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
    await until(() => !menu());
    link.remove();
  }
  await hold();
  const heldMenu = menu();
  if (typeof heldMenu.showPopover === "function") {
    check(
      heldMenu.popover === "manual" && heldMenu.matches(":popover-open"),
      "native light dismiss cannot close a menu on the touch release that opened it",
    );
  }
  const bounds = menu().getBoundingClientRect();
  check(
    bounds.right <= innerWidth && bounds.bottom <= innerHeight,
    "menu fits near the viewport edge",
  );
  check(
    [...menu().querySelectorAll("button")]
      .map((button) => button.textContent)
      .join(",") === "Add reaction,Copy message,Reply,Edit,Delete",
    "allowed commands are arranged in order",
  );
  const actionList = menu().querySelector(".message-action-items");
  actionList.querySelector("button").click();
  await until(() => menu()?.querySelector(".message-reaction-menu"));
  check(
    !actionList.isConnected,
    "the reaction picker replaces the menu focusgroup",
  );
  menu().querySelector('[aria-label="Add reaction 👍"]').click();
  await until(() => !menu());
  check(action === "👍", "the touch menu submits a preset reaction");

  await hold();
  menu().querySelector("button").click();
  await until(() => menu()?.querySelector(".message-reaction-menu"));
  const custom = menu().querySelector("input");
  custom.focus();
  window.visualViewport?.dispatchEvent(new Event("resize"));
  check(
    custom === document.activeElement,
    "keyboard viewport changes keep the custom reaction open",
  );
  custom.value = "nice";
  custom.dispatchEvent(new Event("input", { bubbles: true }));
  await until(() => !menu().querySelector("form button").disabled);
  menu()
    .querySelector("form")
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await until(() => !menu());
  check(action === "nice", "the touch menu submits a custom reaction");

  await hold();
  menu().querySelector('[aria-label*="Reply"]').click();
  await until(() => !menu());
  check(action === "reply", "Reply invokes the existing message action");

  await hold();
  pointer("pointerdown");
  pointer("pointerup");
  await until(() => !menu());
  check(
    action === "reply" && !highlighted(),
    "the next outside tap dismisses and clears the highlight",
  );

  await hold();
  menu().querySelector('[aria-label^="Edit"]').click();
  await until(() => tests.querySelector('textarea[name="message-edit"]'));
  const editor = tests.querySelector('textarea[name="message-edit"]');
  await sleep(100);
  check(
    document.activeElement !== editor,
    "touch Edit opens without focusing the field",
  );
  tests.querySelector('.message-editor button[type="button"]').click();
  await until(() => tests.querySelector(".message-body"));

  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied;
  const installClipboard = (writeText) =>
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  const copy = () =>
    [...menu().querySelectorAll("button")]
      .find((button) => button.textContent === "Copy message")
      .click();
  try {
    installClipboard(async (text) => {
      copied = text;
    });
    await hold();
    copy();
    await until(() => !menu());
    check(copied === message(1).text, "Copy message writes the full message");

    installClipboard(async () => {
      throw new DOMException("Denied", "NotAllowedError");
    });
    await hold();
    copy();
    await until(() => menu()?.querySelector(".message-copy-menu"));
    const field = menu().querySelector("textarea");
    check(
      field.readOnly && field.value === message(1).text,
      "clipboard denial leaves selectable text",
    );
    menu().querySelector("button").click();
    await until(() => !menu());
  } finally {
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete navigator.clipboard;
  }

  if (!touch) return;
  trigger.focus();
  trigger.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  await until(() => menu()?.contains(document.activeElement));
  document.activeElement.dispatchEvent(
    new KeyboardEvent("keydown", { key: "End", bubbles: true }),
  );
  check(
    document.activeElement.textContent === "Delete",
    "keyboard reaches the last item",
  );
  document.activeElement.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await until(() => !menu());
  check(
    document.activeElement === trigger && action === "reply",
    "Escape restores focus without invoking an action",
  );
  const link = document.createElement("a");
  link.href = "#test-link";
  link.textContent = "Linked message";
  body.append(link);
  check(
    getComputedStyle(trigger).clipPath === "none" && trigger.offsetWidth >= 44,
    "rich messages have a visible touch target for actions",
  );
  trigger.click();
  await until(menu);
});

await test("swipe-to-reply follows the finger, commits on release, and preserves other gestures", async () => {
  let replies = 0;
  render(
    h(ConsoleMessage, {
      message: message(1),
      self: "alice",
      date: messageDate(1),
      grouped: true,
      canReply: true,
      onReply: () => replies++,
      onExpandedChange() {},
    }),
    tests,
  );
  const row = tests.querySelector(".chat-message");
  const body = row.querySelector(".message-body");
  const x = innerWidth / 2;
  const start = row.getBoundingClientRect().left;
  const original = Object.getOwnPropertyDescriptor(navigator, "vibrate");
  const pulses = [];
  Object.defineProperty(navigator, "vibrate", {
    configurable: true,
    value: (duration) => pulses.push(duration),
  });
  const pointer = (type, clientX, clientY = 100, target = body) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        pointerType: "touch",
        clientX,
        clientY,
      }),
    );
  try {
    for (const direction of [1, -1]) {
      pointer("pointerdown", x);
      pointer("pointermove", x + direction * 63);
      const outline = getComputedStyle(row, "::before").maskImage;
      pointer("pointermove", x + direction * 64);
      check(
        row.hasAttribute("data-reply-ready") &&
          getComputedStyle(row, "::before").maskImage !== outline,
        "the reply icon fills at the trigger distance",
      );
      pointer("pointermove", x + direction * 63);
      check(
        !row.hasAttribute("data-reply-ready") &&
          getComputedStyle(row, "::before").maskImage === outline,
        "the reply icon returns to its outline below the trigger distance",
      );
      pointer("pointermove", x + direction * 70);
      const icon = getComputedStyle(row, "::before");
      check(
        Math.abs(row.getBoundingClientRect().left - start - direction * 70) <
          1 &&
          icon.opacity === "1" &&
          Number.parseFloat(icon.scale) === -direction,
        "the row follows the touch and the reply icon points toward the message",
      );
      check(
        replies === pulses.length && replies === (direction === 1 ? 0 : 1),
        "dragging does not commit before release",
      );
      pointer("pointerup", x + direction * 70);
      check(!row.hasAttribute("data-reply-ready"), "release clears the fill");
      await until(
        () => Math.abs(row.getBoundingClientRect().left - start) < 0.5,
      );
    }
    check(
      replies === 2 && pulses.length === 2,
      "each committed swipe replies and requests one haptic pulse",
    );

    pointer("pointerdown", x);
    pointer("pointermove", x + 35);
    pointer("pointerup", x + 35);
    pointer("pointerdown", x);
    pointer("pointermove", x + 75, 190);
    pointer("pointerup", x + 75, 190);
    pointer("pointerdown", 5);
    pointer("pointermove", 85);
    pointer("pointerup", 85);
    const link = document.createElement("a");
    link.href = "#swipe-test";
    body.append(link);
    pointer("pointerdown", x, 100, link);
    pointer("pointermove", x + 75, 100, link);
    pointer("pointerup", x + 75, 100, link);
    pointer("pointerdown", x);
    pointer("pointermove", x + 80);
    pointer("pointercancel", x + 80);
    pointer("pointerup", x + 80);
    check(
      replies === 2 &&
        pulses.length === 2 &&
        !row.hasAttribute("data-reply-swiping") &&
        !row.hasAttribute("data-reply-ready") &&
        !document.querySelector(".message-action-menu"),
      "short drags, scrolls, edge swipes, links, and cancellations do not reply",
    );
  } finally {
    if (original) Object.defineProperty(navigator, "vibrate", original);
    else delete navigator.vibrate;
  }
});

await test("swipe-to-reply survives scrolling caused by collapsing a long message", async () => {
  let replies = 0;
  let scrolls = 0;
  const longMessage = { ...message(1), text: "Long line\n".repeat(350) };
  function Conversation() {
    const [expanded, setExpanded] = useState(true);
    return h(
      "section",
      {
        class: "message-list",
        style: { height: "220px" },
        onScroll: () => scrolls++,
      },
      h(ConsoleMessage, {
        message: longMessage,
        self: "alice",
        date: messageDate(1),
        grouped: true,
        canReply: true,
        onReply: () => replies++,
        expanded,
        onExpandedChange: (_, next) => setExpanded(next),
      }),
    );
  }
  render(h(Conversation), tests);
  const list = tests.querySelector(".message-list");
  const preview = list.querySelector(".message-preview");
  const row = list.querySelector(".chat-message");
  await until(() => list.querySelector(".message-expand-toggle"));
  list.scrollTop = list.scrollHeight;
  await until(() => scrolls > 0);
  list.querySelector(".message-expand-toggle").click();
  const [collapse] = preview.getAnimations();
  collapse.pause();
  collapse.currentTime = 0;
  await until(() => preview.matches(".folded[data-message-resizing]"));

  const x = innerWidth / 2;
  const text = preview.querySelector("p");
  const viewport = list.getBoundingClientRect();
  const y = (viewport.top + viewport.bottom) / 2;
  function pointer(type, dx = 0) {
    text.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        pointerType: "touch",
        clientX: x + dx,
        clientY: y,
      }),
    );
  }
  try {
    for (const [index, direction] of [1, -1].entries()) {
      check(
        preview.offsetHeight > list.clientHeight &&
          document.elementFromPoint(x, y) === text,
        "the touch starts on the visible part of a clipped preview",
      );
      pointer("pointerdown");
      if (index === 0) {
        pointer("pointermove", 20);
        check(row.hasAttribute("data-reply-swiping"), "the swipe begins");
      }
      const previousScrolls = scrolls;
      const previousTop = list.scrollTop;
      collapse.currentTime = 75 * (index + 1);
      await until(
        () => scrolls > previousScrolls && list.scrollTop < previousTop,
      );
      if (index === 0)
        check(
          row.style.getPropertyValue("--reply-swipe-x") === "20px",
          "the row does not snap back when the timeline scrolls",
        );
      pointer("pointermove", 85 * direction);
      check(
        row.hasAttribute("data-reply-ready") && replies === index,
        "collapse scrolls do not cancel a horizontal swipe before release",
      );
      pointer("pointerup", 85 * direction);
      check(replies === index + 1, "release opens one reply");
    }
  } finally {
    collapse.finish();
  }
});

await test("same-minute message bars join without gaps and break on minute, author and unread changes", async () => {
  const start = Math.floor(Date.now() / 60000) * 60;
  let entries = [
    { ...message(1), from: "alice", time: start + 5 },
    {
      ...message(2),
      from: "alice",
      time: start + 25,
      reactions: { "👍": ["bob"] },
    },
    {
      ...message(3),
      from: "alice",
      time: start + 59,
      reply: { id: "m-1", from: "alice", text: "Reply in the same minute" },
    },
    { ...message(4), from: "alice", time: start + 60 },
    { ...message(5), from: "bob", time: start + 61 },
    { ...message(6), from: "alice", time: start + 62 },
  ].map((item) => ({
    kind: "message",
    key: item.id,
    order: item.sequence,
    message: item,
  }));
  let bars = true,
    unread = null;
  const history = { current: null },
    timeline = { current: null },
    end = { current: null },
    bottom = { current: false };
  function draw() {
    render(
      h(
        "div",
        {
          class: bars ? "show-message-bars" : "",
          style: { display: "flex", flexDirection: "column", height: "650px" },
        },
        h(MessageList, {
          motionScope: "bar-run-test",
          revision: 1,
          historyReady: true,
          entries,
          username: "alice",
          pending: false,
          debug: false,
          allowHtml: false,
          latex: false,
          messageBars: bars,
          permissions: [
            "r:message.read",
            "w:message.react",
            "w:message.create",
          ],
          commands: [{ name: "/react" }, { name: "/reply" }],
          unreadBoundary: unread,
          atBottom: bottom,
          historyElement: history,
          virtualTimeline: timeline,
          end,
          onReact() {},
          onReply() {},
          onDelete() {},
          loadSequence() {},
          onEdit: async () => true,
          onScroll() {},
        }),
      ),
      tests,
    );
  }
  const row = (id) => tests.querySelector(`#message-m-${id}`);
  const bar = (id) =>
    row(id).querySelector(".message-content").getBoundingClientRect();
  draw();
  await until(() => row(6));
  for (const [before, after] of [
    [1, 2],
    [2, 3],
  ]) {
    check(
      Math.abs(bar(before).bottom - bar(after).top) <= 0.5,
      `bars ${before} and ${after} meet exactly, without opacity overlap`,
    );
    check(bar(before).left === bar(after).left, "connected bar segments align");
  }
  check(
    row(2).classList.contains("grouped"),
    "same-minute continuation keeps its compact header",
  );
  check(
    !row(4).classList.contains("grouped") &&
      row(4).querySelector(".message-meta"),
    "next minute starts a fresh header",
  );
  for (const [before, after] of [
    [3, 4],
    [4, 5],
    [5, 6],
  ])
    check(
      bar(after).top > bar(before).bottom + 1,
      `new bar starts between ${before} and ${after}`,
    );
  unread = 2;
  draw();
  await until(() => tests.querySelector(".unread-divider"));
  check(
    !row(1).classList.contains("message-bar-continues") &&
      !row(2).classList.contains("message-bar-continued"),
    "unread divider breaks the line",
  );
  entries = entries.filter((entry) => entry.message.sequence !== 2);
  unread = null;
  draw();
  await until(() => !row(2));
  await until(() => Math.abs(bar(1).bottom - bar(3).top) <= 0.5);
  bars = false;
  draw();
  await until(() => row(4).classList.contains("grouped"));
  check(
    getComputedStyle(row(1).querySelector(".message-content"))
      .borderLeftWidth === "0px",
    "disabled bars preserve the original transcript grouping and layout",
  );
});

for (const view of ["team", "@command", "@direct:bob"]) {
  await test(`/clear preserves chat and composing after a denied command in ${view}`, async () => {
    const savedHash = location.hash;
    history.replaceState(null, "", `#room=${encodeURIComponent(view)}`);
    const OriginalSocket = window.WebSocket;
    const frames = [];
    const clear = {
      name: "/clear",
      usage: "/clear",
      description: "Clear command output",
      requirements: "",
      section: "General",
      admin: false,
      console: false,
    };
    const state = {
      ...empty,
      commands: [
        {
          name: "/help",
          usage: "/help",
          description: "Help",
          requirements: "",
          section: "General",
          admin: false,
          console: false,
        },
      ],
      rooms: [
        {
          name: "team",
          id: "team-id",
          owner: "owner",
          members: ["alice"],
          permissions: ["r:message.read", "w:message.create"],
          commands: [clear],
          messages: Array.from({ length: 1000 }, (_, i) => message(i + 1)),
        },
      ],
      private_peers: ["bob"],
      direct: [{ ...message(1001), to: "bob", private_id: "private-id" }],
      private_access: {
        "@direct:bob": {
          id: "private-id",
          permissions: ["r:message.read", "w:message.create"],
          commands: [clear],
        },
      },
      unread: {
        team: { revision: 1, count: 0, first: null, oldest: 1, through: 1000 },
        "@direct:bob": {
          revision: 1,
          count: 0,
          first: null,
          oldest: 1001,
          through: 1001,
        },
      },
    };
    class TestSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify(state) });
        });
      }
      send(raw) {
        const frame = JSON.parse(raw);
        frames.push(frame);
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({
              kind: "notice",
              id: frame.id,
              text: "sent",
            }),
          }),
        );
      }
      close() {
        this.readyState = 3;
      }
    }
    api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.read = async () => ({ ok: true });
    api.me = async () => state;
    api.history = async () => ({
      view: "team",
      messages: state.rooms[0].messages,
      revision: 1,
      has_before: false,
      has_after: false,
    });
    window.WebSocket = TestSocket;
    try {
      render(
        h(Chat, {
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
      await until(() => tests.querySelector(".connection.online"));
      const input = tests.querySelector(".composer textarea");
      const expectedView = view === "@command" ? "team" : view;
      await until(
        () =>
          new URLSearchParams(location.hash.slice(1)).get("room") ===
          expectedView,
      );
      const sequence = view === "@direct:bob" ? 1001 : 1000;
      const retainedMessage = () =>
        tests.querySelector(`[data-sequence="${sequence}"]`);
      await until(retainedMessage);
      async function submit(text) {
        input.value = text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        await until(() => input.value === text);
        await sleep(50);
        tests
          .querySelector(".composer")
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
      }
      await submit("/debug on");
      await until(() => tests.querySelector(".console-output.error"));
      check(frames.length === 0, "missing command grant is rejected locally");

      await submit("/clear");
      await until(() => !tests.querySelector(".console-output"));
      check(retainedMessage(), "The existing chat message remains visible");
      check(frames.length === 0, "Clear runs locally");

      const nextText = "still responsive";
      await submit(nextText);
      await until(() => frames.length === 1);
      check(
        frames[0].text.includes(nextText),
        "submission sends after rejection",
      );
    } finally {
      render(null, tests);
      window.WebSocket = OriginalSocket;
      history.replaceState(null, "", savedHash || location.pathname);
    }
  });
}

await test("keyboard history paging works without scroll overflow and ignores editors", async () => {
  const viewport = document.createElement("section");
  viewport.style.cssText = "height:200px;overflow:auto";
  viewport.tabIndex = 0;
  viewport.append(document.createTextNode("Short page"));
  const editor = document.createElement("textarea");
  viewport.append(editor);
  tests.append(viewport);
  let older = 0,
    newer = 0,
    loading = false;
  const p = probe(() =>
    useHistoryPaging(
      { current: viewport },
      true,
      loading,
      true,
      true,
      () => older++,
      () => newer++,
    ),
  );
  p.update();
  await sleep(50);
  viewport.dispatchEvent(
    new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
  );
  viewport.dispatchEvent(
    new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }),
  );
  check(
    older === 1 && newer === 1,
    "keyboard directions load history even on a short page",
  );
  editor.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
  );
  viewport.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Home", ctrlKey: true, bubbles: true }),
  );
  check(older === 1, "editor and modified keys keep their normal behavior");
  loading = true;
  p.update();
  await sleep(30);
  viewport.dispatchEvent(
    new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
  );
  check(older === 1, "keyboard paging cannot duplicate an in-flight request");
  p.close();
  viewport.dispatchEvent(
    new KeyboardEvent("keydown", { key: "End", bubbles: true }),
  );
  check(newer === 1, "unmount removes keyboard listeners");
});

await test("unread shortcut hides at its target and returns only above it", async () => {
  api.read = async () => ({ ok: true });
  const viewport = document.createElement("section");
  viewport.style.cssText = "height:200px;overflow:auto";
  const content = document.createElement("div");
  content.style.height = "2000px";
  viewport.append(content);
  tests.append(viewport);
  let sequence = 90;
  const context = {
    selected: "a",
    conversationId: "a-id",
    unread: { first: 90, count: 11, oldest: 1, through: 100 },
    messages: [80, 90, 100].map(message),
    historyReady: true,
    output: [],
    settingsOpen: false,
    conversationListOpen: false,
    status: "online",
    loadSequence() {
      throw new Error("target is already loaded");
    },
    virtualTimeline: {
      current: {
        position: () => ({ sequence, offset: 0 }),
        scrollToSequence: (target) => {
          sequence = target;
        },
      },
    },
    atBottom: { current: false },
    historyElement: { current: viewport },
    hasAfter: true,
  };
  const p = probe(() => useReadTracking(context));
  try {
    p.update();
    await sleep(50);
    check(
      !p.current.showJumpToUnread,
      "initial entry at unread target has no unread shortcut",
    );
    sequence = 80;
    p.current.updateNavigation();
    await until(() => p.current.showJumpToUnread);
    sequence = 90;
    p.current.updateNavigation();
    await until(() => !p.current.showJumpToUnread);
    sequence = 100;
    p.current.updateNavigation();
    await sleep(30);
    check(
      !p.current.showJumpToUnread,
      "reading past the target does not offer a backward unread jump",
    );
    sequence = 80;
    p.current.updateNavigation();
    await until(() => p.current.showJumpToUnread);
    context.virtualTimeline.current.offsetForSequence = () => 16;
    p.current.updateNavigation();
    await until(() => !p.current.showJumpToUnread);
    context.virtualTimeline.current.offsetForSequence = () =>
      viewport.clientHeight + 1;
    p.current.updateNavigation();
    await until(() => p.current.showJumpToUnread);
  } finally {
    p.close();
  }
});

await test("unread navigation resolves a deleted target after paging and within loaded history", async () => {
  api.read = async () => ({ ok: true });
  const viewport = document.createElement("section");
  viewport.style.cssText = "height:200px;overflow:auto";
  const content = document.createElement("div");
  content.style.height = "2000px";
  viewport.append(content);
  tests.append(viewport);
  const jumps = [],
    loads = [];
  const bottom = { current: false };
  const context = {
    selected: "a",
    conversationId: "a-id",
    unread: { first: null, count: 0, oldest: 1, through: 100 },
    messages: [80, 81, 82].map(message),
    historyReady: true,
    historyLoading: false,
    output: [],
    settingsOpen: false,
    conversationListOpen: false,
    status: "online",
    loadSequence: (sequence) => loads.push(sequence),
    virtualTimeline: {
      current: {
        position: () => ({ sequence: 80, offset: 0 }),
        scrollToSequence: (sequence) => jumps.push(sequence),
      },
    },
    atBottom: bottom,
    historyElement: { current: viewport },
    hasAfter: true,
  };
  const p = probe(() => useReadTracking(context));
  p.update();
  await sleep(30);
  bottom.current = false;
  context.unread = { ...context.unread, first: 90, count: 11 };
  p.update();
  await until(() => p.current.showJumpToUnread);
  p.current.jumpToUnread();
  check(loads[0] === 90, "unloaded destination requests an around page");
  context.historyLoading = true;
  context.messages = [88, 89, 91, 92].map(message);
  context.unread = { ...context.unread, first: 91, count: 10 };
  p.update();
  await sleep(30);
  check(jumps.length === 0, "wait for the history request to complete");
  context.historyLoading = false;
  p.update();
  await until(() => jumps[0] === 91);
  check(!p.current.showJumpToUnread, "fallback consumes the unread jump once");
  context.unread = { ...context.unread, first: null, count: 0 };
  p.update();
  await sleep(30);
  context.unread = { ...context.unread, first: 90, count: 2 };
  p.update();
  await until(() => p.current.showJumpToUnread);
  p.current.jumpToUnread();
  check(
    jumps[1] === 91 && loads.length === 1,
    "loaded gaps resolve immediately without another request",
  );
  p.close();
});

for (const width of [1100, 360].filter((width) => width <= innerWidth)) {
  await test(`unread notice motion leaves scroll geometry stable at ${width}px`, async () => {
    function Notice({ visible, unread = false }) {
      const ref = useHistoryNoticeMotion();
      return h(
        "div",
        {
          style: {
            width: `${width}px`,
            height: "400px",
            display: "flex",
            flexDirection: "column",
          },
        },
        h(
          "div",
          { class: "history-notices", ref },
          visible &&
            h(
              "div",
              { class: "unread-bar", key: "room" },
              h(
                "button",
                null,
                unread ? "Jump to unread ↓" : "Jump to bottom ↓",
              ),
            ),
        ),
        h(
          "section",
          { class: "message-list" },
          Array.from({ length: 30 }, (_, i) =>
            h("div", { key: i, style: { height: "100px" } }, `Message ${i}`),
          ),
        ),
      );
    }
    const paint = () =>
      new Promise((resolve) => requestAnimationFrame(resolve));
    render(h(Notice, { visible: false }), tests);
    await sleep(100);
    const viewport = tests.querySelector(".message-list");
    const originalHeight = viewport.clientHeight;
    viewport.scrollTop = 800;
    render(h(Notice, { visible: true }), tests);
    await until(() => tests.querySelector(".unread-bar"));
    const bar = tests.querySelector(".unread-bar");
    check(
      viewport.clientHeight === originalHeight,
      "floating notice reserves no message space",
    );
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      await until(() =>
        bar
          .getAnimations()
          .some((animation) => animation.playState === "running"),
      );
      const effect = bar
        .getAnimations()
        .find((animation) => animation.playState === "running").effect;
      check(
        effect.getTiming().duration === 120,
        "notice timing matches shared 120 ms controls",
      );
      check(
        effect
          .getKeyframes()
          .every(
            (frame) =>
              !frame.transform?.includes("scale") &&
              frame.opacity === undefined,
          ),
        "notice only slides, without scaling or fading",
      );
    }
    const heights = [],
      tops = [],
      translations = [];
    for (let i = 0; i < 12; i++) {
      await paint();
      heights.push(viewport.clientHeight);
      tops.push(viewport.scrollTop);
      const transform = getComputedStyle(bar).transform;
      translations.push(
        transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42,
      );
    }
    check(
      Math.max(...heights) - Math.min(...heights) <= 1,
      `notice motion must not resize the viewport each frame: ${heights}`,
    );
    check(
      Math.max(...tops) - Math.min(...tops) <= 1,
      "notice motion must not shift the reading position",
    );
    const bounds = viewport.getBoundingClientRect();
    check(
      document
        .elementFromPoint(bounds.left + 40, bounds.top + 16)
        ?.closest(".message-list") === viewport,
      "transparent space beside the floating button passes clicks through to messages",
    );
    const jump = bar.querySelector("button");
    const jumpBounds = jump.getBoundingClientRect();
    if (jumpBounds.right < innerWidth)
      check(
        jump.contains(
          document.elementFromPoint(
            jumpBounds.left + jumpBounds.width / 2,
            jumpBounds.top + jumpBounds.height / 2,
          ),
        ),
        "floating button still receives clicks",
      );
    check(
      translations.every(
        (value, index) =>
          value <= 0.5 && (!index || value >= translations[index - 1] - 0.5),
      ),
      `notice enters in one direction with no bounce: ${translations}`,
    );
    check(
      getComputedStyle(viewport).overscrollBehaviorY === "none",
      "chat disables elastic overscroll",
    );
    render(h(Notice, { visible: true, unread: true }), tests);
    await sleep(180);
    check(
      tests.querySelector(".unread-bar") === bar,
      "changing the jump action keeps the same notice node",
    );
    viewport.scrollTo({ top: 1200, behavior: "smooth" });
    render(h(Notice, { visible: false }), tests);
    const removalHeights = [];
    for (let i = 0; i < 12; i++) {
      await paint();
      removalHeights.push(viewport.clientHeight);
    }
    check(
      Math.max(...removalHeights) - Math.min(...removalHeights) <= 1,
      `notice exit must not fight an active scroll: ${removalHeights}`,
    );
  });
}

for (const width of [1100, 360]) {
  await test(`history navigation starts unread, restores rooms and loads automatically at ${width}px`, async () => {
    const savedHash = location.hash;
    const OriginalSocket = window.WebSocket;
    const savedWidth = tests.style.width;
    tests.style.width = `${width}px`;
    history.replaceState(null, "", "#room=a");
    const all = Array.from({ length: 300 }, (_, i) => ({
      ...message(i + 1),
      text: `Message ${i + 1}: ${"你好 🙂 ".repeat((i % 4) + 1)}`,
    }));
    let state = {
      ...empty,
      rooms: ["a", "b"].map((name) => ({
        name,
        id: `${name}-id`,
        owner: "alice",
        members: ["alice"],
        permissions: ["r:message.read", "w:message.create"],
        commands: [],
        messages: all.slice(-20).map((m) => ({ ...m, id: `${name}-${m.id}` })),
      })),
      unread: {
        a: { revision: 1, count: 181, first: 120, oldest: 1, through: 300 },
        b: { revision: 1, count: 0, first: null, oldest: 1, through: 300 },
      },
    };
    const requests = [];
    let socket;
    class TestSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        socket = this;
        queueMicrotask(() => this.onopen?.());
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    window.WebSocket = TestSocket;
    api.me = async () => state;
    api.read = async () => ({ ok: true });
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
    api.history = async (view, _signal, range) => {
      requests.push({ view, ...range });
      let start = Math.max(0, all.length - 100);
      if (range.around) start = Math.max(0, range.around - 50);
      if (range.before) start = Math.max(0, range.before - 101);
      if (range.after) start = range.after;
      const batch = all.slice(start, start + 100);
      return {
        view,
        revision: state.unread[view].revision,
        messages: batch.map((m) => ({ ...m, id: `${view}-${m.id}` })),
        has_before: start > 0,
        has_after: start + batch.length < all.length,
      };
    };
    const button = (label) =>
      [...tests.querySelectorAll("button")].find(
        (node) => node.textContent.trim() === label,
      );
    const rowOffset = (sequence) => {
      const row = tests.querySelector(`[data-sequence="${sequence}"]`);
      const viewport = tests.querySelector(".message-list");
      return row
        ? row.closest("[data-virtual-key]").getBoundingClientRect().top -
            viewport.getBoundingClientRect().top
        : Infinity;
    };
    try {
      render(
        h(Chat, {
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
      await until(
        () => Math.abs(rowOffset(120)) < 80,
        () =>
          JSON.stringify({
            actual: rowOffset(120),
            top: tests.querySelector(".message-list")?.scrollTop,
            requests,
          }),
      );
      await sleep(180);
      check(
        !button("Jump to unread ↓"),
        `entry at the first unread message does not offer a redundant unread jump: ${JSON.stringify(
          {
            offset: rowOffset(120),
            top: tests.querySelector(".message-list")?.scrollTop,
            height: tests.querySelector(".message-list")?.clientHeight,
            first: [...tests.querySelectorAll("[data-sequence]")]
              .filter(
                (node) =>
                  node.getBoundingClientRect().bottom >
                  tests.querySelector(".message-list").getBoundingClientRect()
                    .top,
              )
              .slice(0, 2)
              .map((node) => ({
                sequence: node.dataset.sequence,
                offset: rowOffset(Number(node.dataset.sequence)),
              })),
          },
        )}`,
      );
      check(
        !button("Older messages") &&
          !button("Newer messages") &&
          !button("Latest messages"),
        "manual paging controls are removed",
      );
      check(
        !tests.textContent.includes("Loading history…"),
        "automatic paging has no routine loading notice",
      );
      const viewport = tests.querySelector(".message-list");
      viewport.scrollTop += Math.max(300, viewport.clientHeight);
      viewport.dispatchEvent(new Event("scroll"));
      await sleep(150);
      const visibleRow = [...viewport.querySelectorAll("[data-sequence]")].find(
        (node) =>
          node.getBoundingClientRect().bottom >
          viewport.getBoundingClientRect().top,
      );
      const sequence = Number(visibleRow.dataset.sequence);
      const offset = rowOffset(sequence);
      const choose = (name) =>
        [...tests.querySelectorAll(".sidebar .room-link")].find(
          (node) => node.querySelector(".chat-row-name")?.textContent === name,
        );
      choose("b").click();
      await until(
        () =>
          tests.querySelector(".conversation h1")?.textContent.trim() === "b",
        () =>
          JSON.stringify({
            heading: tests.querySelector(".conversation h1")?.textContent,
            hash: location.hash,
            requests: requests.slice(-5),
          }),
      );
      await sleep(150);
      choose("a").click();
      await until(
        () => Math.abs(rowOffset(sequence) - offset) < 2,
        () =>
          JSON.stringify({
            sequence,
            offset,
            actual: rowOffset(sequence),
            top: viewport.scrollTop,
            requests: requests.slice(-5),
          }),
      );
      // Model the server's read acknowledgement before checking the bottom-only
      // action; the floating control intentionally gives unread priority.
      state = {
        ...state,
        unread: {
          ...state.unread,
          a: { ...state.unread.a, count: 0, first: null },
        },
      };
      socket.onmessage?.({ data: JSON.stringify(state) });
      if (!button("Jump to bottom ↓")) {
        // Load enough older history to be three screens from the loaded edge.
        viewport.scrollTop = 0;
        viewport.dispatchEvent(new Event("scroll"));
        viewport.dispatchEvent(
          new WheelEvent("wheel", { deltaY: -100, bubbles: true }),
        );
      }
      await until(() => button("Jump to bottom ↓"));
      button("Jump to bottom ↓").click();
      await until(
        () => rowOffset(300) < viewport.clientHeight && rowOffset(300) > -100,
        () =>
          JSON.stringify({
            offset: rowOffset(300),
            top: viewport.scrollTop,
            height: viewport.clientHeight,
            extent: viewport.scrollHeight,
            heading: tests.querySelector(".conversation h1")?.textContent,
            hash: location.hash,
            notices: tests.querySelector(".history-notices")?.textContent,
            requests: requests.slice(-5),
            rows: [...viewport.querySelectorAll("[data-sequence]")].map(
              (node) => node.dataset.sequence,
            ),
          }),
      );
      await sleep(450);
      check(!button("Jump to bottom ↓"), "bottom shortcut hides after arrival");
      // Start a new unread boundary while this room is being read above the tail.
      viewport.scrollTop -= viewport.clientHeight * 4;
      viewport.dispatchEvent(new Event("scroll"));
      await sleep(100);
      const previousNotice = tests.querySelector(
        ".history-notices .unread-bar",
      );
      all.push(
        ...[301, 302, 303].map((sequence) => ({
          ...message(sequence),
          text: "New arrival",
        })),
      );
      state = {
        ...state,
        rooms: state.rooms.map((room) =>
          room.name === "a"
            ? {
                ...room,
                messages: all
                  .slice(-20)
                  .map((m) => ({ ...m, id: `a-${m.id}` })),
              }
            : room,
        ),
        unread: {
          ...state.unread,
          a: {
            ...state.unread.a,
            revision: 4,
            count: 3,
            first: 301,
            through: 303,
          },
        },
      };
      socket.onmessage?.({ data: JSON.stringify(state) });
      await until(() => button("Jump to unread ↓"));
      check(
        tests.querySelectorAll(".history-notices button").length === 1,
        "only one floating jump button is shown",
      );
      check(
        !/\d+ unread/u.test(
          tests.querySelector(".history-notices").textContent,
        ),
        "floating navigation has no unread count",
      );
      check(
        tests.querySelector(".history-notices .unread-bar"),
        "new unread notice is inside the AutoAnimate container",
      );
      check(
        !previousNotice ||
          tests.querySelector(".history-notices .unread-bar") ===
            previousNotice,
        "new unread messages update the existing notice without competing exit/entry animations",
      );
      button("Jump to unread ↓").click();
      await until(
        () => rowOffset(301) < viewport.clientHeight && rowOffset(301) > -100,
      );
      await sleep(450);
      check(
        !button("Jump to unread ↓"),
        "the unread shortcut disappears after one use",
      );
      state = {
        ...state,
        unread: {
          ...state.unread,
          a: { ...state.unread.a, first: 302, count: 2 },
        },
      };
      const afterJump = viewport.scrollTop;
      socket.onmessage?.({ data: JSON.stringify(state) });
      await sleep(200);
      check(
        !button("Jump to unread ↓"),
        "advancing read acknowledgements cannot reoffer the jump",
      );
      check(
        Math.abs(viewport.scrollTop - afterJump) < 2,
        "read acknowledgements preserve the reading position",
      );
      // Scrolling up fetches earlier pages without a button.
      const count = requests.length;
      viewport.scrollTop = 1000;
      viewport.dispatchEvent(new Event("scroll"));
      await sleep(100);
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      await until(() =>
        requests.slice(count).some((request) => request.before),
      );
    } finally {
      render(null, tests);
      tests.style.width = savedWidth;
      window.WebSocket = OriginalSocket;
      history.replaceState(null, "", savedHash || location.pathname);
    }
  });
}

await test("partial palette input stays local and cannot block other settings from syncing", async () => {
  let state = { values: {}, sync: { instance: "preferences", revision: 0 } };
  await connectPreferences("browser-palette-test", async (patch) => {
    state = {
      values: { ...state.values, ...patch },
      sync: { instance: "preferences", revision: state.sync.revision + 1 },
    };
    return state;
  });
  function AppearanceProbe() {
    const appearance = useTheme();
    const { fonts, setFonts } = useChatPreferences();
    return h(AppearanceSettings, {
      ...appearance,
      fonts,
      onChange: setFonts,
      onThemeChange: appearance.setTheme,
      onSeedsChange: appearance.setSeeds,
    });
  }
  try {
    render(h(AppearanceProbe), tests);
    tests.querySelector('[value="custom"]').click();
    await until(() => tests.querySelector("#palette-base"));
    const original = state.values["palette.base"];
    const input = tests.querySelector("#palette-base");
    input.focus();
    input.value = "#12";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const font = tests.querySelector("#chat-font-size");
    font.value = "22";
    font.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => tests.querySelector("#chat-font-size").value === "22");
    await flushPreferences();
    check(
      state.values["palette.base"] === original,
      "incomplete color never reaches cloud settings",
    );
    check(
      state.values["font.chat"] === "22",
      "incomplete color cannot reject unrelated font changes",
    );
    input.value = "#123abc";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPreferences();
    check(state.values["palette.base"] === "#123abc", "valid full color syncs");
    input.value = "#abc";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(30);
    input.blur();
    await flushPreferences();
    check(
      state.values["palette.base"] === "#aabbcc",
      "short color expands before syncing on blur",
    );
  } finally {
    render(null, tests);
    disconnectPreferences();
    applyAppearance("light", false, defaultSeeds);
    document.documentElement.style.removeProperty("--chat-font-size");
    document.documentElement.style.removeProperty("--ui-font-size");
  }
});

await test("account preferences update rendered controls and appearance across devices", async () => {
  let state = { values: {}, sync: { instance: "preferences", revision: 0 } };
  await connectPreferences("browser-preferences-test", async (patch) => {
    state = {
      values: { ...state.values, ...patch },
      sync: { instance: "preferences", revision: state.sync.revision + 1 },
    };
    return state;
  });
  const view = probe(() => ({
    chat: useChatPreferences(),
    botStatus: useBotStatus("browser-preferences-test", true),
    appearance: useTheme(),
    external: useExternalAvatars(),
  }));
  try {
    view.update();
    await sleep(80);
    check(view.current.botStatus[0], "bot status defaults to visible");
    state = {
      values: {
        ...state.values,
        theme: "dark",
        "font.chat": "23",
        name_colors: "true",
        message_bars: "true",
        allow_html: "true",
        external_avatars: "true",
        bot_status: "false",
      },
      sync: { instance: "preferences", revision: state.sync.revision + 1 },
    };
    receivePreferences(state);
    await until(
      () =>
        view.current.chat.fonts.chat === 23 &&
        view.current.chat.showNameColors &&
        view.current.chat.messageBars &&
        view.current.chat.allowHtml &&
        !view.current.botStatus[0] &&
        view.current.external[0] &&
        view.current.appearance.theme === "dark",
    );
    await until(
      () =>
        document.documentElement.dataset.theme === "dark" &&
        document.documentElement.style.getPropertyValue("--chat-font-size") ===
          "23px",
    );
    view.current.chat.setMessageBars(false);
    view.current.botStatus[1](true);
    await flushPreferences();
    check(
      state.values.message_bars === "false" &&
        state.values.bot_status === "true",
      "local control patches cloud settings",
    );
    check(
      state.values.theme === "dark" && state.values.allow_html === "true",
      "patch preserves settings received from the other device",
    );
  } finally {
    view.close();
    disconnectPreferences();
    applyAppearance("light", false, defaultSeeds);
    document.documentElement.style.removeProperty("--chat-font-size");
    document.documentElement.style.removeProperty("--ui-font-size");
  }
});

await test("bot status stays local on older servers without blocking other preferences", async () => {
  const account = crypto.randomUUID();
  const sync = { instance: "older-server", revision: 0 };
  let values = {};
  await connectPreferences(account, async (patch) => {
    if (Object.hasOwn(patch, "bot_status"))
      throw new Error("Invalid user preference.");
    values = { ...values, ...patch };
    return { values, sync: { ...sync, revision: ++sync.revision } };
  });
  const view = probe(() => ({
    botStatus: useBotStatus(account, false),
    chat: useChatPreferences(),
  }));
  const reloaded = probe(() => useBotStatus(account, false));
  try {
    view.update();
    check(view.current.botStatus[0], "bot status starts enabled");
    view.current.botStatus[1](false);
    view.current.chat.setMessageBars(false);
    await flushPreferences();
    check(
      values.message_bars === "false",
      "the older server still saves other settings",
    );
    reloaded.update();
    check(!reloaded.current[0], "the local choice survives remounting");
  } finally {
    reloaded.close();
    view.close();
    disconnectPreferences();
  }
});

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
  await connectPreferences("browser-color-test", async (patch, initialize) => {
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
  });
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
      getComputedStyle(tests.querySelector(".message-body")).borderLeftWidth ===
        "0px",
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
      [...tests.querySelectorAll(".settings-navigation button")]
        .find((button) => button.textContent === label)
        .click();
      await until(() =>
        tests.querySelector(`.settings-content[aria-label="${label}"]`),
      );
    }
    async function preferences() {
      if (!tests.querySelector('[aria-label="Settings"]')) {
        tests.querySelector('[aria-label="Open navigation"]').click();
        await until(() => tests.querySelector('[aria-label="Settings"]'));
      }
      tests.querySelector('[aria-label="Settings"]').click();
      await until(() => tests.querySelector(".settings-dialog[open]"));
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
    check(
      tests
        .querySelector('.settings-content[aria-label="Appearance"]')
        .lastElementChild.matches(".settings-reset"),
      "Reset defaults is the last control in Appearance",
    );
    check(
      performance
        .getEntriesByType("resource")
        .some((entry) => entry.name.includes("NameColorSettings.tsx")),
      "Appearance loads the color picker lazily",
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
        getComputedStyle(tests.querySelector(".settings-dialog"))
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
        tests.querySelector(".settings-dialog[open]"),
      `picker Escape returns focus without closing Settings: active=${document.activeElement?.outerHTML.slice(0, 200)}, dialog=${!!tests.querySelector(".settings-dialog[open]")}`,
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
      quoteBar.top >= outerBar.top && messageBody.bottom <= outerBar.bottom + 1,
      "outer bar spans reply and body",
    );
    check(
      getComputedStyle(tests.querySelector(".message-body")).borderLeftWidth ===
        "0px",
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
      await until(() => tests.querySelector("#name-color-scopes:not([inert])"));
      const menu = tests.querySelector("#name-color-scopes:not([inert])");
      check(
        getComputedStyle(menu).backgroundColor ===
          getComputedStyle(tests.querySelector(".settings-dialog"))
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
      .querySelector('[aria-describedby="message-bars-preference-description"]')
      .click();
    tests
      .querySelector('[aria-describedby="name-borders-preference-description"]')
      .click();
    await until(
      () => getComputedStyle(author("alice")).borderLeftWidth === "0px",
    );
    check(
      getComputedStyle(tests.querySelector(".reply-quote")).borderLeftWidth ===
        "4px",
      "turning message bars off retains reply quote bar",
    );
    await selectSettingsTab("Appearance");
    check(
      !tests.querySelector("#message-bar-opacity"),
      "Appearance hides the opacity slider when bars are disabled",
    );
    tests.querySelector('[aria-label="Close settings"]').click();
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
      () => author("carol") && !author("carol").hasAttribute("data-name-color"),
    );
    check(
      !author("bob")?.hasAttribute("data-name-color"),
      "reset removes cached live author color",
    );
    await preferences();
    const afterEnabled = requests.length;
    tests
      .querySelector('[aria-describedby="name-colors-preference-description"]')
      .click();
    await until(() => !socket.colors);
    await selectSettingsTab("Appearance");
    check(
      !tests.querySelector(".name-color-setting"),
      "Appearance hides the picker when name colors are disabled",
    );
    tests.querySelector('[aria-label="Close settings"]').click();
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
        { class: "settings-content" },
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
  check(panel(), "saving keeps the draft open and blocks toggling the picker");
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
  panel().querySelector('.name-color-option[data-name-color="green"]').click();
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

await test("login requests name colors by default in its first authenticated snapshot", async () => {
  const key = "commonroom-name-colors";
  const saved = localStorage.getItem(key);
  const login = api.login,
    me = api.me;
  const requests = [];
  try {
    localStorage.removeItem(key);
    api.login = async () => ({ ok: true });
    api.me = async (enabled) => {
      requests.push(enabled);
      return { ...empty, colors: { alice: "violet" } };
    };
    let received;
    render(
      h(Login, {
        initialError: "",
        onLogin(account) {
          received = account;
        },
      }),
      tests,
    );
    tests
      .querySelector("form")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await until(() => received);
    check(
      requests.length === 1 &&
        requests[0] &&
        received.colors.alice === "violet",
      "login supplies colors before rendering Chat",
    );
  } finally {
    api.login = login;
    api.me = me;
    if (saved === null) localStorage.removeItem(key);
    else localStorage.setItem(key, saved);
  }
});

await test("attachment remounts share pending status and warm rows skip loading motion", async () => {
  const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";
  const originalFetch = window.fetch;
  const serviceWorker = Object.getOwnPropertyDescriptor(
    navigator,
    "serviceWorker",
  );
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: undefined,
  });
  const pending = deferred();
  let calls = 0;
  mediaStatusCache.clear();
  window.fetch = async (address, options) => {
    calls++;
    await pending.promise;
    return mediaResolution(address, options, { filename: "photo.png" });
  };

  function draw(attachmentId = id) {
    render(
      h(
        CollapsibleMessage,
        { expanded: true, onExpandedChange() {} },
        h(
          ManagedAttachment,
          { id: attachmentId },
          h("div", { "data-attachment": true, style: "height:180px" }, "Ready"),
        ),
      ),
      tests,
    );
  }
  try {
    draw();
    await until(() => calls === 1);
    for (let index = 0; index < 8; index++) {
      render(null, tests);
      draw();
      await sleep(40);
    }
    check(calls === 1, "fast virtual remounts retain one metadata request");
    pending.resolve();
    await until(() => tests.querySelector("[data-attachment]"));
    await sleep(250);
    const height = tests
      .querySelector(".collapsible-message")
      .getBoundingClientRect().height;
    for (let index = 0; index < 4; index++) {
      render(null, tests);
      draw();
      check(
        !tests.querySelector(".attachment-loading"),
        "warm rows render their content synchronously",
      );
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(requestAnimationFrame);
        check(
          Math.abs(
            tests.querySelector(".collapsible-message").getBoundingClientRect()
              .height - height,
          ) < 1,
          "real message wrapper does not replay a placeholder reveal on warm remount",
        );
      }
    }
    check(calls === 1, "completed status skips subsequent remount requests");
    draw("d5cd8a44-d8b7-4c63-91fe-3cc63f106179");
    check(
      tests.querySelector('.managed-attachment[aria-busy="true"]'),
      "a changed file identity cannot retain the old file's checked state",
    );
    await until(
      () =>
        calls === 2 &&
        tests.querySelector('.managed-attachment[aria-busy="false"]'),
    );
    check(calls === 2, "a replacement file resolves its own metadata once");
  } finally {
    pending.resolve();
    render(null, tests);
    window.fetch = originalFetch;
    if (serviceWorker)
      Object.defineProperty(navigator, "serviceWorker", serviceWorker);
    else delete navigator.serviceWorker;
    mediaStatusCache.clear();
  }
});

await test("expired attachments preserve filenames across media kinds and themes", async () => {
  const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";
  const path = new URL(`api/media/${id}/file`, document.baseURI).pathname;
  const filename = "quarterly-report-原稿.pdf";
  let expired = true;
  let denied = false;
  api.mediaStatus = async () => {
    if (denied) throw new Error("Network unavailable");
    return {
      media_id: id,
      path,
      filename,
      size: 123,
      content_type: "application/pdf",
      expires: Math.ceil(Date.now() / 1000) + 1,
      expired,
    };
  };
  const theme = document.documentElement.dataset.theme;
  try {
    for (const mode of ["light", "dark"]) {
      document.documentElement.dataset.theme = mode;
      for (const markdown of [
        `![image](${path})`,
        `[video](${path} "media:video")`,
        `[audio](${path} "media:audio")`,
        `[document](${path} "media:html")`,
        `[drawing](${path} "media:svg")`,
        `[download](${path})`,
      ]) {
        render(
          h(MarkdownContent, { nodes: markdownNodes(markdown), mentions: [] }),
          tests,
        );
        await until(() => tests.querySelector(".attachment-expired"));
        check(
          tests.textContent.includes(filename),
          "original filename is retained",
        );
        check(
          tests.textContent.includes("Attachment expired"),
          "expiry label is explicit",
        );
        check(
          !tests.querySelector(
            "img:not(.attachment-expired-icon),video,audio,a,button",
          ),
          "expired attachments have no broken media or dead actions",
        );
        const icon = tests.querySelector(".attachment-expired-icon");
        await until(() => icon.complete);
        check(icon.naturalWidth > 0, "approved SVG icon loads successfully");
        const bounds = icon.getBoundingClientRect();
        check(
          bounds.width === bounds.height &&
            bounds.width > 0 &&
            bounds.width <= 40,
          "the placeholder icon stays at its regular size inside Markdown",
        );
        check(
          getComputedStyle(tests.querySelector(".attachment-expired"))
            .backgroundColor !== "rgba(0, 0, 0, 0)",
          "placeholder uses themed surface",
        );
        render(null, tests);
      }
    }
    expired = false;
    render(
      h(MarkdownContent, {
        nodes: markdownNodes(`[download](${path})`),
        mentions: [],
      }),
      tests,
    );
    await until(() => tests.querySelector("a"));
    expired = true;
    await until(() => tests.querySelector(".attachment-expired"));
    render(null, tests);
    denied = true;
    render(
      h(MarkdownContent, {
        nodes: markdownNodes(`[download](${path})`),
        mentions: [],
      }),
      tests,
    );
    await until(() => tests.querySelector("a"));
    check(
      !tests.querySelector(".attachment-expired"),
      "network/access failures are not labeled expiry",
    );
  } finally {
    if (theme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }
});

for (const width of [1000, 320]) {
  await test(`legacy reply quotes reveal originals outside the virtual window (${width}px)`, async () => {
    const start = Math.floor(Date.now() / 60000) * 60;
    const entries = Array.from({ length: 60 }, (_, index) => {
      const item = {
        ...message(index + 1),
        from: "alice",
        time: start + index,
        text: `message ${index + 1} `.repeat(6),
      };
      return {
        kind: "message",
        key: item.id,
        order: item.sequence,
        message: item,
      };
    });
    entries.at(-1).message.reply = {
      id: "m-1",
      from: "alice",
      text: "message 1",
    };
    const history = { current: null },
      timeline = { current: null },
      end = { current: null },
      bottom = { current: true };
    render(
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            height: "500px",
            width: `${width}px`,
          },
        },
        h(MessageList, {
          motionScope: "quote-jump-test",
          revision: 1,
          historyReady: true,
          entries,
          username: "alice",
          pending: false,
          debug: false,
          allowHtml: false,
          latex: false,
          permissions: ["r:message.read", "w:message.create"],
          commands: [{ name: "/reply" }],
          unreadBoundary: null,
          atBottom: bottom,
          historyElement: history,
          virtualTimeline: timeline,
          end,
          onReact() {},
          onReply() {},
          onDelete() {},
          loadSequence() {},
          onEdit: async () => true,
          onScroll() {},
        }),
      ),
      tests,
    );
    await until(() => tests.querySelector("#message-m-1"));
    const viewport = tests.querySelector(".message-list");
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));
    await until(() => tests.querySelector("#message-m-60"));
    await until(() => tests.querySelector("#message-m-1") === null);
    check(
      tests.querySelector("#message-m-60"),
      "last message is rendered at bottom",
    );
    tests.querySelector(".reply-quote").click();
    await until(() => tests.querySelector("#message-m-1"));
    await until(() => !timeline.current?.isScrolling?.());
    const element = tests.querySelector("#message-m-1");
    const target = element.getBoundingClientRect();
    const bounds = viewport.getBoundingClientRect();
    check(
      target.top >= bounds.top && target.bottom <= bounds.bottom,
      "original message is scrolled into view",
    );
    const probe = document.createElement("div");
    probe.style.background = "var(--wash)";
    tests.append(probe);
    const wash = getComputedStyle(probe).backgroundColor;
    probe.remove();
    check(
      getComputedStyle(element).backgroundColor === wash,
      "original message flashes the hover wash",
    );
    await new Promise((resolve) => setTimeout(resolve, 1400));
    check(
      getComputedStyle(element).backgroundColor === "rgba(0, 0, 0, 0)",
      "the highlight fades after the jump",
    );
  });

  await test(`reply quotes page to originals outside the loaded history (${width}px)`, async () => {
    const start = Math.floor(Date.now() / 60000) * 60;
    const page = (first, last) =>
      Array.from({ length: last - first + 1 }, (_, index) => {
        const item = {
          ...message(first + index),
          from: "alice",
          time: start + first + index,
          text: `message ${first + index} `.repeat(6),
        };
        return {
          kind: "message",
          key: item.id,
          order: item.sequence,
          message: item,
        };
      });
    const initial = page(101, 160);
    initial.at(-1).message.reply = {
      id: "m-1",
      from: "alice",
      text: "message 1",
      sequence: 1,
    };
    const loaded = page(1, 60);
    const history = { current: null },
      timeline = { current: null },
      end = { current: null },
      bottom = { current: true };
    const requested = [];
    let paged = false;
    const mount = (entries) =>
      render(
        h(
          "div",
          {
            style: {
              display: "flex",
              flexDirection: "column",
              height: "500px",
              width: `${width}px`,
            },
          },
          h(MessageList, {
            motionScope: "quote-page-test",
            revision: 1,
            historyReady: true,
            entries,
            username: "alice",
            pending: false,
            debug: false,
            allowHtml: false,
            latex: false,
            permissions: ["r:message.read", "w:message.create"],
            commands: [{ name: "/reply" }],
            unreadBoundary: null,
            atBottom: bottom,
            historyElement: history,
            virtualTimeline: timeline,
            end,
            onReact() {},
            onReply() {},
            onDelete() {},
            loadSequence(sequence) {
              requested.push(sequence);
              setTimeout(() => {
                paged = true;
                mount(loaded);
              }, 0);
            },
            onEdit: async () => true,
            onScroll() {},
          }),
        ),
        tests,
      );
    mount(initial);
    await until(() => tests.querySelector("#message-m-101"));
    const viewport = tests.querySelector(".message-list");
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));
    await until(() => tests.querySelector("#message-m-160"));
    tests.querySelector(".reply-quote").click();
    await until(() => paged);
    await until(() => tests.querySelector("#message-m-1"));
    check(
      requested.length === 1 && requested[0] === 1,
      "the missing original is requested by sequence",
    );
    await until(() => !timeline.current?.isScrolling?.());
    const element = tests.querySelector("#message-m-1");
    const target = element.getBoundingClientRect();
    const bounds = viewport.getBoundingClientRect();
    check(
      target.top >= bounds.top && target.bottom <= bounds.bottom,
      "the paged-to original is scrolled into view",
    );
  });
}

await test("slow upward scrolling survives visible image layout updates", async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 180;
  canvas.height = 120;
  canvas.getContext("2d").fillRect(0, 0, 180, 120);
  const source = canvas.toDataURL();
  const messages = Array.from({ length: 60 }, (_, i) => ({
    ...message(i + 1),
    markdown: true,
    text: i === 59 ? `![preview](${source})` : `Message ${i + 1}`,
  }));
  const state = {
    ...empty,
    rooms: [
      {
        name: "a",
        id: "a-id",
        owner: "alice",
        members: ["alice"],
        permissions: ["r:message.read", "w:message.create"],
        commands: [],
        messages,
      },
    ],
    unread: {
      a: { revision: 1, count: 0, first: null, oldest: 1, through: 60 },
    },
  };
  const originalSocket = window.WebSocket;
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  };
  api.me = async () => state;
  api.read = async () => ({ ok: true });
  api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
  api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
  api.history = async (view) => ({
    view,
    revision: 1,
    messages,
    has_before: false,
    has_after: false,
  });
  history.replaceState(null, "", "#room=a");
  try {
    render(
      h(Chat, {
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
    await until(() => tests.querySelector(".message-markdown img")?.complete);
    await sleep(400);
    const viewport = tests.querySelector(".message-list");
    const image = viewport.querySelector("img");
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));
    const initialTop = viewport.scrollTop;
    check(initialTop > 100, "fixture has scrollable history");
    for (let step = 0; step < 8; step++) {
      viewport.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -2, bubbles: true }),
      );
      viewport.scrollTop -= 2;
      viewport.dispatchEvent(new Event("scroll"));
      // A preview can keep changing size while small wheel deltas arrive.
      image.style.height = `${121 + step}px`;
      await sleep(240);
      check(
        viewport.scrollTop <= initialTop - (step + 1) * 2 + 1,
        `small upward movement survives preview measurement (step ${step})`,
      );
    }
  } finally {
    render(null, tests);
    window.WebSocket = originalSocket;
  }
});

await test("mounted reply jumps release bottom following and clean up motion", async () => {
  const original = window.matchMedia;
  const listeners = new Set();
  let reduced = false;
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
  const entries = [1, 2, 3].map((sequence) => ({
    kind: "message",
    key: `m-${sequence}`,
    order: sequence,
    message: message(sequence),
  }));
  entries[2].message.reply = { id: "m-1", from: "alice", text: "hello" };
  const bottom = { current: true };
  let scope = "mounted-reply";
  const mount = () =>
    render(
      h(
        "div",
        {
          style: { height: "300px", display: "flex", flexDirection: "column" },
        },
        h(MessageList, {
          motionScope: scope,
          revision: 1,
          historyReady: true,
          entries,
          username: "alice",
          pending: false,
          debug: false,
          allowHtml: false,
          latex: false,
          permissions: [],
          commands: [],
          unreadBoundary: null,
          atBottom: bottom,
          historyElement: { current: null },
          virtualTimeline: { current: null },
          end: { current: null },
          onReact() {},
          onReply() {},
          onDelete() {},
          onScroll() {},
          loadSequence() {
            throw new Error("loaded originals must not fetch history");
          },
          onEdit: async () => true,
        }),
      ),
      tests,
    );
  try {
    mount();
    await until(() => tests.querySelector(".reply-quote"));
    const target = tests.querySelector("#message-m-1");
    tests.querySelector(".reply-quote").click();
    check(
      bottom.current === false,
      "mounted jumps release bottom intent synchronously",
    );
    await until(() => target.getAnimations().length > 0);
    const animation = target.getAnimations()[0];
    check(animation, "a mounted target is highlighted");
    reduced = true;
    for (const listener of listeners) listener();
    check(
      animation.playState === "idle",
      "reduced motion cancels the highlight",
    );
    tests.querySelector(".reply-quote").click();
    check(
      target.getAnimations().length === 0,
      "reduced motion skips new highlights",
    );
    reduced = false;
    tests.querySelector(".reply-quote").click();
    await until(() => target.getAnimations().length > 0);
    const beforeSwitch = target.getAnimations()[0];
    scope = "another-conversation";
    mount();
    await until(() => beforeSwitch.playState === "idle");
    tests.querySelector(".reply-quote").click();
    await until(() => target.getAnimations().length > 0);
    const beforeUnmount = target.getAnimations()[0];
    render(null, tests);
    check(beforeUnmount.playState === "idle", "unmount cancels the highlight");
    check(listeners.size === 0, "unmount removes preference listeners");
  } finally {
    render(null, tests);
    window.matchMedia = original;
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

await test("bot credential controls show local dates and insert IDs at wide and compact widths", async () => {
  const credential = {
    id: "11111111-2222-4333-8444-555555555555",
    bot: "helper",
    label: "production",
    kind: "worker",
  };
  const command = {
    name: "/bot",
    usage: "/bot token rm <credential id>",
    description: "Manage bots",
  };
  const pluginCommands = [];
  for (const width of [1200, 320]) {
    const input = { current: null };
    const credentials = [
      credential,
      { ...credential, id: "other-credential", label: "secondary" },
    ];
    function Probe({ available = credentials }) {
      const composer = useCommandComposer({
        botCommands: pluginCommands,
        selected: "",
        direct: false,
        peer: null,
        state: { ...empty, bots: ["helper"], bot_credentials: available },
        room: undefined,
        input,
        pending: false,
        aliases: {},
        serverCommands: [command],
        availableCommands: [command],
        send(event) {
          event.preventDefault();
        },
      });
      return h(
        "section",
        { style: { width: `${width}px`, maxWidth: "100%" } },
        [
          h(ConsoleOutput, {
            entry: {
              command: "/bot token ls helper",
              result: JSON.stringify([
                { ...credential, created: 1793283033, expires: null },
              ]),
              error: false,
            },
          }),
          h(Composer, {
            minimumComposerHeight: 40,
            actualComposerHeight: 40,
            hints: composer.hints,
            activeHint: composer.activeHint,
            replyTarget: null,
            input,
            draft: composer.draft,
            pending: false,
            canWrite: true,
            startResize() {},
            moveResize() {},
            endResize() {},
            resizeComposer() {},
            acceptHint: composer.acceptHint,
            cancelReply() {},
            send(event) {
              event.preventDefault();
            },
            edit: composer.edit,
            keydown: composer.keydown,
            selectCaret: composer.selectCaret,
          }),
        ],
      );
    }
    render(h(Probe), tests);
    await until(() => tests.textContent.includes("No expiry"));
    const expectedDate = new Intl.DateTimeFormat(undefined, {
      dateStyle: "full",
      timeStyle: "long",
    }).format(new Date(1793283033000));
    check(
      tests.textContent.includes(expectedDate),
      "credential creation uses a readable local date",
    );
    check(
      !tests.textContent.includes("1793283033"),
      "raw epoch seconds are not displayed",
    );
    const textarea = tests.querySelector("textarea");
    textarea.focus();
    textarea.value = "/bot token rm ";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => tests.querySelector('[role="option"] button'));
    const hint = tests.querySelector('[role="option"] button');
    check(
      hint.textContent === "helper · production",
      "suggestion identifies the bot and label",
    );
    check(
      hint.title.includes("worker") && hint.title.includes(credential.id),
      "suggestion describes type and ID",
    );
    hint.click();
    await until(() => textarea.value === `/bot token rm ${credential.id} `);
    textarea.value = "/bot token rm production";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => tests.querySelector('[role="option"] button'));
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => textarea.value === `/bot token rm ${credential.id} `);
    check(
      tests.querySelector("section").scrollWidth <=
        tests.querySelector("section").clientWidth + 2,
      "credential output does not overflow its container",
    );
    check(
      tests.querySelector("section").getBoundingClientRect().width <= width + 1,
      "controls fit their responsive container",
    );
    textarea.value = "/bot token rm ";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => tests.querySelectorAll('[role="option"]').length === 2);
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => textarea.value === `/bot token rm ${credential.id} `);
    render(h(Probe, { available: [] }), tests);
    await until(() => !tests.querySelector('[role="option"]'));
    render(null, tests);
  }
});

await test("reply composer keeps Unicode display names on one line", () => {
  const shortName = "生物戏牛蛙";
  const longName = "生物戏牛蛙🐂".repeat(20);
  for (const [width, name, truncated] of [
    [600, longName, true],
    [280, shortName, false],
    [220, longName, true],
    [220, "Alice", false],
  ]) {
    render(
      h(
        "div",
        { style: { width: `${width}px` } },
        h(Composer, {
          minimumComposerHeight: 40,
          actualComposerHeight: 40,
          hints: [],
          activeHint: -1,
          replyTarget: { id: "m-1", from: name, text: "这是啥bug" },
          input: { current: null },
          draft: "",
          pending: false,
          canWrite: true,
        }),
      ),
      tests,
    );
    const preview = tests.querySelector(".reply-composer");
    const profile = preview.querySelector(".user-card-trigger");
    const heading = preview.querySelector("strong");
    const snippet = preview.querySelector("p");
    const cancel = preview.querySelector('[aria-label="Cancel reply"]');
    check(
      profile.textContent === name,
      "the full display name remains available",
    );
    check(
      heading.offsetHeight <=
        Math.ceil(parseFloat(getComputedStyle(heading).lineHeight)),
      `${name} stays on one line at ${width}px`,
    );
    const isTruncated = profile.scrollWidth > profile.clientWidth;
    check(
      isTruncated === truncated &&
        getComputedStyle(profile).textOverflow === "ellipsis",
      `only overflowing names are truncated at ${width}px (name width ${profile.scrollWidth}px, button width ${profile.clientWidth}px)`,
    );
    check(
      profile.getBoundingClientRect().bottom <=
        snippet.getBoundingClientRect().top &&
        profile.getBoundingClientRect().right <
          cancel.getBoundingClientRect().left,
      "the profile button clears the snippet and cancel button",
    );
  }
});

await test("Safari IME confirmation never sends or selects composer hints", async () => {
  const input = { current: null };
  let sent = 0;
  const send = (event) => {
    event.preventDefault();
    sent++;
  };
  function Probe() {
    const composer = useCommandComposer({
      botCommands: [],
      selected: "team",
      direct: false,
      peer: null,
      state: empty,
      room: undefined,
      input,
      pending: false,
      aliases: {},
      serverCommands: [],
      availableCommands: [],
      send,
    });
    return h(Composer, {
      minimumComposerHeight: 40,
      actualComposerHeight: 40,
      hints: composer.hints,
      activeHint: composer.activeHint,
      replyTarget: null,
      input,
      draft: composer.draft,
      pending: false,
      canWrite: true,
      startResize() {},
      moveResize() {},
      endResize() {},
      resizeComposer() {},
      acceptHint: composer.acceptHint,
      cancelReply() {},
      send,
      edit: composer.edit,
      keydown: composer.keydown,
      selectCaret: composer.selectCaret,
    });
  }
  render(h(Probe), tests);
  const textarea = tests.querySelector("textarea");
  textarea.value = "中文";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(10);
  const touchFirst = prefersManualTextInput();
  const key = (init = {}) => {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    textarea.dispatchEvent(event);
    return event;
  };
  check(
    !key({ isComposing: true }).defaultPrevented && sent === 0,
    "native composing Enter stays with the IME",
  );
  check(
    !key({ keyCode: 229 }).defaultPrevented && sent === 0,
    "Safari's IME key code is ignored even without isComposing",
  );
  textarea.dispatchEvent(
    new CompositionEvent("compositionstart", { bubbles: true }),
  );
  check(
    !key().defaultPrevented && sent === 0,
    "composition events guard unmarked candidate Enter",
  );
  textarea.dispatchEvent(
    new CompositionEvent("compositionend", { bubbles: true }),
  );
  check(
    !key().defaultPrevented && sent === 0,
    "Safari's late Enter after compositionend only commits the candidate",
  );
  textarea.dispatchEvent(
    new CompositionEvent("compositionstart", { bubbles: true }),
  );
  await sleep(10);
  check(
    !key({ key: "Tab" }).defaultPrevented && sent === 0,
    "a new composition cancels the previous reset timer",
  );
  textarea.dispatchEvent(
    new CompositionEvent("compositionend", { bubbles: true }),
  );
  await sleep(10);
  check(
    !key({ shiftKey: true }).defaultPrevented && sent === 0,
    "Shift+Enter still inserts a newline after composition",
  );
  check(
    key().defaultPrevented === !touchFirst && sent === (touchFirst ? 0 : 1),
    "a deliberate Return inserts a mobile newline and sends on desktop",
  );
  textarea.dispatchEvent(
    new CompositionEvent("compositionstart", { bubbles: true }),
  );
  textarea.focus();
  textarea.blur();
  key();
  check(
    sent === (touchFirst ? 0 : 2),
    "leaving the input resets an interrupted composition",
  );
  const point = (pointerType) =>
    textarea.dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerType,
        isPrimary: true,
        bubbles: true,
      }),
    );
  point("touch");
  check(
    textarea.enterKeyHint === "enter",
    "the soft keyboard advertises Return",
  );
  const previous = sent;
  check(
    !key().defaultPrevented && sent === previous,
    "touch typing keeps Return for newlines on a hybrid device",
  );
  tests.querySelector(".send-button").click();
  check(
    sent === previous + 1,
    "the Send button still submits the mobile draft",
  );
  point("mouse");
  check(
    key().defaultPrevented === !touchFirst &&
      sent === previous + (touchFirst ? 1 : 2),
    "switching to a mouse restores the desktop shortcut on a hybrid device",
  );
});

await test("name-color menus survive mouse clicks without native button focus", async () => {
  const { NameColorSettings } =
    await import("../../src/components/settings/NameColorSettings.tsx");
  render(
    h(
      "section",
      { class: "settings-content", tabIndex: 0 },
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
      "Couldn't connect to the server. Check your connection and try again.",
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
      tests.querySelector(".name-color-toggle:not(.name-scope-toggle)").click();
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
        panel().querySelector('.name-color-option[aria-pressed="true"]').dataset
          .nameColor === "blue",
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
  const { DisplayName } = await import("../../src/components/DisplayName.tsx");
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
    section: "account",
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
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
    await until(() => tests.querySelector("#account-displayname"));
    const input = tests.querySelector("#account-displayname");
    if (prefersManualTextInput())
      check(document.activeElement !== input, "touch leaves text entry opt-in");
    else await until(() => document.activeElement === input);
    const scope = tests.querySelector("#displayname-scope");
    check(
      scope.textContent.trim() === "Everywhere",
      "scope defaults to Everywhere",
    );
    scope.click();
    await until(() => tests.querySelector("#displayname-scopes:not([inert])"));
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
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
    await until(() => tests.querySelector("#account-displayname"));
    const blank = tests.querySelector("#account-displayname");
    blank.value = "";
    blank.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(10);
    submit();
    await until(() => requests.at(-1).value === null);
    await until(() => !tests.querySelector("#account-displayname"));
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
    await until(() => tests.querySelector("#account-displayname"));
    await chooseScope("#a");
    await until(
      () => tests.querySelector("#account-displayname").value === "Room Alice",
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
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
    await until(() => tests.querySelector("#account-displayname"));
    check(
      tests.querySelector("#displayname-scope").textContent.trim() ===
        "Everywhere",
      "reopening starts at Everywhere",
    );
    await chooseScope("#roomB");
    await until(() => tests.querySelector("#account-displayname").value === "");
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
      section: "account",
      onAccountCommand: async () => ({ kind: "notice", id: 1, text: "ok" }),
    };
    const saved = [];
    api.setDisplayName = async (value, room) => {
      saved.push({ value, room });
      return { ok: true };
    };
    render(h(AccountEditor, props), tests);
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
    await until(() => tests.querySelector("#account-displayname"));
    if (!prefersManualTextInput())
      await until(
        () =>
          tests.querySelector("#account-displayname") ===
          document.activeElement,
      );
    tests.querySelector("#displayname-scope").click();
    await until(() => tests.querySelector("#displayname-scopes:not([inert])"));
    [
      ...tests.querySelectorAll(
        '#displayname-scopes:not([inert]) [role="option"]',
      ),
    ]
      .find((option) => option.textContent.trim() === "#review")
      .click();
    await until(
      () => tests.querySelector("#account-displayname").value === "Room Alice",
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
      tests.querySelector('#account-displayname-editor button[type="submit"]');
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
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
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
    await until(() => tests.querySelector("#displayname-scopes:not([inert])"));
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
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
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
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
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
        tests.querySelector("table").getBoundingClientRect().width <= width + 1,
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
    section: "account",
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
    tests.querySelector('[aria-controls="account-displayname-editor"]').click();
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

await test("text editors only take automatic focus for desktop input", async () => {
  const { AccountEditor } =
    await import("../../src/components/settings/AccountEditor.tsx");
  const { AliasSettings } =
    await import("../../src/components/AliasSettings.tsx");
  const state = {
    ...empty,
    account_access: {
      ...empty.account_access,
      commands: [{ name: "/user" }],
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
  for (const [editor, input, section] of [
    ["rename", "name", "account"],
    ["displayname", "displayname", "account"],
    ["password", "old-password", "security"],
  ]) {
    render(h(AccountEditor, { state, section, pending: false }), tests);
    tests.querySelector(`[aria-controls="account-${editor}-editor"]`).click();
    await checkEditor(`#account-${input}`, desktop);
    render(null, tests);
  }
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

await test("account save errors preserve drafts and remain visible until a successful retry", async () => {
  const { AccountEditor } =
    await import("../../src/components/settings/AccountEditor.tsx");
  const state = {
    ...empty,
    account_access: {
      ...empty.account_access,
      commands: [{ name: "/user" }],
      permissions: ["w:account.rename.own", "w:account.password.own"],
    },
  };
  let response = { kind: "error", id: 1, text: "Username already exists." };
  let network = false;
  const props = {
    state,
    pending: false,
    section: "account",
    onAccountCommand: async () => {
      if (network)
        throw new Error("Disconnected. Wait for the connection to recover.");
      return response;
    },
  };
  render(h(AccountEditor, props), tests);
  tests.querySelector(".account-setting-action").click();
  await until(() => tests.querySelector("#account-name"));
  const input = tests.querySelector("#account-name");
  input.value = "new-name";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(10);
  const submit = () =>
    tests
      .querySelector("form")
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  submit();
  await until(
    () => tests.querySelector('[role="alert"]')?.textContent === response.text,
  );
  check(input.value === "new-name", "server rejection retains the name draft");
  response = {
    kind: "error",
    id: 4,
    text: "Storage unavailable; rename was not applied.",
  };
  submit();
  await until(
    () =>
      tests.querySelector('[role="alert"]')?.textContent ===
      "Couldn't save your changes right now. Please try again.",
  );
  network = true;
  submit();
  await until(() =>
    tests.querySelector('[role="alert"]')?.textContent.includes("Disconnected"),
  );
  check(input.value === "new-name", "network rejection retains the name draft");
  network = false;
  response = { kind: "notice", id: 2, text: "Username changed." };
  submit();
  await until(() => !tests.querySelector("#account-name"));
  check(
    tests.querySelector('[role="status"]').textContent === response.text,
    "successful retry closes the editor and reports confirmation",
  );
  render(null, tests);
  response = { kind: "error", id: 3, text: "Current password is incorrect." };
  render(h(AccountEditor, { ...props, section: "security" }), tests);
  tests.querySelector(".account-setting-action").click();
  await until(() => tests.querySelector("#account-old-password"));
  for (const [id, value] of [
    ["account-old-password", "old"],
    ["account-new-password", "new"],
    ["account-confirm-password", "new"],
  ]) {
    const field = tests.querySelector(`#${id}`);
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await sleep(10);
  submit();
  await until(
    () => tests.querySelector('[role="alert"]')?.textContent === response.text,
  );
  check(
    tests.querySelector("#account-new-password").value === "new",
    "rejected password saves preserve inputs for correction",
  );
});

await test("avatar upload failures retain the crop and expose a retryable error", async () => {
  const { AvatarSettings } =
    await import("../../src/components/AvatarSettings.tsx");
  let attempts = 0;
  api.allocateAvatar = async () => {
    attempts++;
    throw new ApiError(503, "Avatar storage unavailable.");
  };
  api.abandonMedia = async () => ({ ok: true });
  render(h(AvatarSettings, { state: empty }), tests);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  const transfer = new DataTransfer();
  transfer.items.add(new File([blob], "avatar.png", { type: "image/png" }));
  const file = tests.querySelector('input[type="file"]');
  file.files = transfer.files;
  file.dispatchEvent(new Event("change", { bubbles: true }));
  const confirm = () =>
    [...tests.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === "Confirm and upload",
    );
  await until(() => confirm() && !confirm().disabled);
  const crop = tests.querySelector(".avatar-crop canvas");
  confirm().click();
  await until(
    () =>
      tests.querySelector('[role="alert"]')?.textContent ===
        "Couldn't save your changes right now. Please try again." &&
      !confirm()?.disabled,
  );
  check(
    tests.querySelector(".avatar-crop canvas") === crop,
    "the selected image and crop remain available after failure",
  );
  check(
    !tests.textContent.includes("Avatar updated."),
    "failed uploads never claim success",
  );
  confirm().click();
  await until(() => attempts === 4 && !confirm()?.disabled);
  check(
    tests.querySelector(".avatar-crop canvas") === crop,
    "the same crop can be retried without selecting a file again",
  );
});

await test("touch scrolling keeps the visible message in place during history backfill", async () => {
  const history = { current: null };
  const timeline = { current: null };
  const bottom = { current: false };
  const end = { current: null };
  const entries = Array.from({ length: 60 }, (_, index) => {
    const item = message(index + 1);
    return {
      kind: "message",
      key: item.id,
      order: item.sequence,
      message: item,
    };
  });
  function draw(loaded) {
    render(
      h(
        "div",
        {
          style: { height: "350px", display: "flex", flexDirection: "column" },
        },
        h(MessageList, {
          motionScope: "touch-history",
          revision: 0,
          historyReady: true,
          entries: loaded,
          username: "alice",
          permissions: [],
          commands: [],
          atBottom: bottom,
          historyElement: history,
          virtualTimeline: timeline,
          end,
        }),
      ),
      tests,
    );
  }
  draw(entries.slice(10));
  const viewport = history.current;
  viewport.scrollTop = 130;
  await sleep(120);
  const anchor = timeline.current.position();
  const row = tests.querySelector(`[data-virtual-key="m-${anchor.sequence}"]`);
  const before = row.getBoundingClientRect().top;
  const top = viewport.scrollTop;
  const touchTarget = document.createElement("span");
  row.append(touchTarget);
  const touch = (type) =>
    Object.assign(new Event(type, { bubbles: true }), {
      changedTouches: [{ identifier: 1 }],
    });
  touchTarget.dispatchEvent(touch("touchstart"));
  draw(entries);
  await sleep(120);
  check(viewport.scrollTop === top, "backfill does not interrupt the gesture");
  check(
    Math.abs(row.getBoundingClientRect().top - before) <= 1,
    "spacers keep the visible anchor in place during the gesture",
  );
  touchTarget.remove();
  touchTarget.dispatchEvent(touch("touchend"));
  viewport.dispatchEvent(new Event("scrollend"));
  await until(() => viewport.scrollTop > top);
  check(
    Math.abs(row.getBoundingClientRect().top - before) <= 1,
    "the final scroll correction is visually stationary",
  );
});

await test("new-message announcements exclude initial history, backfill and virtual remounts", async () => {
  const bottom = { current: true },
    history = { current: null },
    timeline = { current: null },
    end = { current: null };
  const entry = (sequence) => ({
    kind: "message",
    key: `m-${sequence}`,
    order: sequence,
    message: message(sequence),
  });
  let entries = [entry(2)];
  const draw = () =>
    render(
      h(
        "div",
        {
          style: { height: "300px", display: "flex", flexDirection: "column" },
        },
        h(MessageList, {
          motionScope: "announcements",
          revision: entries.length,
          historyReady: true,
          entries,
          username: "alice",
          pending: false,
          debug: false,
          allowHtml: false,
          latex: false,
          permissions: [],
          commands: [],
          unreadBoundary: null,
          atBottom: bottom,
          historyElement: history,
          virtualTimeline: timeline,
          end,
          onReact() {},
          onReply() {},
          onDelete() {},
          onScroll() {},
          loadSequence() {},
          onEdit: async () => true,
        }),
      ),
      tests,
    );
  draw();
  await sleep(150);
  const log = () => tests.querySelector('[role="log"]');
  check(log() && !log().textContent.trim(), "initial history is silent");
  check(
    !history.current.hasAttribute("aria-live"),
    "virtual history is not a live region",
  );
  entries = [
    ...entries,
    { ...entry(3), message: { ...message(3), text: "a new arrival" } },
  ];
  draw();
  await until(() => log().textContent.includes("a new arrival"));
  entries = [entry(1), ...entries];
  draw();
  await sleep(150);
  check(
    !log().textContent.trim(),
    "backfill does not replay history or the previous arrival",
  );
  history.current.dispatchEvent(new Event("scroll"));
  await sleep(150);
  check(!log().textContent.trim(), "virtual remounts do not announce history");
});

await test("message images learn dimensions once and preserve responsive sizing on virtual remount", async () => {
  const previousWidth = tests.style.width;
  tests.style.width = "180px";
  try {
    for (const [width, height] of [
      [600, 80],
      [80, 640],
    ]) {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").fillRect(0, 0, width, height);
      const src = canvas.toDataURL();
      check(
        src.length <= 4096,
        "fixture fits the bounded dimension key budget",
      );
      const draw = () =>
        render(
          h(
            "div",
            { class: "message-markdown" },
            h(ExternalImage, { src, alt: "Measured image" }),
          ),
          tests,
        );
      draw();
      let image = tests.querySelector("img");
      check(
        image.loading === "eager",
        "unknown dimensions do not create a dimensionless lazy image",
      );
      await until(
        () =>
          image.complete &&
          image.naturalWidth === width &&
          image.hasAttribute("width"),
      );
      check(
        image.getAttribute("width") === String(width) &&
          image.getAttribute("height") === String(height),
        "attributes reflect intrinsic dimensions",
      );
      const first = image.getBoundingClientRect();
      check(
        first.width <= 180 && first.height <= 500,
        "image fits the available width and height cap",
      );
      check(
        Math.abs(first.width / first.height - width / height) < 0.02,
        "responsive sizing preserves the intrinsic aspect ratio",
      );
      render(null, tests);
      draw();
      image = tests.querySelector("img");
      check(
        image.loading === "lazy" &&
          image.getAttribute("width") === String(width) &&
          image.getAttribute("height") === String(height),
        "virtual remount has explicit real dimensions before loading",
      );
      await until(() => image.complete && image.naturalWidth === width);
      check(
        Math.abs(image.getBoundingClientRect().height - first.height) < 1,
        "warm row geometry is stable",
      );
      render(null, tests);
    }
  } finally {
    tests.style.width = previousWidth;
  }
});

await test("external message images require URL-specific consent", async () => {
  const first = "https://tracker.invalid/first.png";
  const second = "https://tracker.invalid/second.png";
  const draw = (src) =>
    render(
      h(MarkdownContent, {
        nodes: markdownNodes(`![Picture](${src})`),
        mentions: [],
      }),
      tests,
    );
  draw(first);
  check(
    !tests.querySelector("img"),
    "remote image has no network-capable element before consent",
  );
  const button = tests.querySelector("button");
  check(
    button?.textContent.includes("tracker.invalid"),
    "consent identifies the destination",
  );
  button.click();
  await until(
    () =>
      tests.querySelector("img:not(.attachment-expired-icon)") ||
      tests.querySelector('[aria-label="Retry image"]'),
  );
  const approved = tests.querySelector("img:not(.attachment-expired-icon)");
  if (approved) {
    check(approved.src === first, "approved image loads");
    check(
      approved.referrerPolicy === "no-referrer",
      "image requests omit page referrers",
    );
    approved.dispatchEvent(new Event("error"));
  }
  await until(() => tests.querySelector(".attachment-expired-icon"));
  check(
    tests.textContent.includes("Image unavailable") &&
      tests
        .querySelector('[aria-label="Retry image"] img.attachment-expired-icon')
        ?.src.includes("attachment-expired"),
    "failed images reuse the existing missing-file asset and remain retryable",
  );
  const missingIcon = tests
    .querySelector(".attachment-expired-icon")
    .getBoundingClientRect();
  const placeholder = tests
    .querySelector(".attachment-expired")
    .getBoundingClientRect();
  check(
    missingIcon.width <= 40 &&
      missingIcon.height <= 40 &&
      placeholder.height < 100,
    "failed images use a compact placeholder rather than the image's remembered dimensions",
  );
  draw(second);
  check(!tests.querySelector("img"), "an edited URL requires fresh consent");
  draw("data:image/png;base64,iVBORw0KGgo=");
  check(tests.querySelector("img"), "embedded raster images remain immediate");
});

for (const native of [false, true]) {
  await test(`composer grows and shrinks with ${native ? "native" : "fallback"} sizing`, async () => {
    const supports = CSS.supports;
    if (native && !supports.call(CSS, "field-sizing", "content")) return;
    CSS.supports = (...args) =>
      args[0] === "field-sizing" ? native : supports.apply(CSS, args);
    let edit;
    function Editor() {
      const input = useRef(null);
      const [draft, setDraft] = useState("");
      edit = setDraft;
      const { actualComposerHeight } = useComposerResize(14, input, draft);
      return h("textarea", {
        ref: input,
        value: draft,
        style: { width: "180px", height: `${actualComposerHeight}px` },
      });
    }
    try {
      render(h(Editor), tests);
      const element = tests.querySelector("textarea");
      await sleep(80);
      const minimum = element.getBoundingClientRect().height;
      edit("line\n".repeat(8));
      await until(() => element.getBoundingClientRect().height > minimum + 20);
      edit("");
      await until(() => element.getBoundingClientRect().height <= minimum + 2);
      check(
        native
          ? !document.querySelector('[name="message-size-mirror"]')
          : document.querySelector('[name="message-size-mirror"]'),
        "only fallback sizing uses a mirror",
      );
    } finally {
      render(null, tests);
      CSS.supports = supports;
    }
  });
}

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
      new URLSearchParams(location.hash.slice(1)).get("room") === "@direct:bob",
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
    const bob = [...tests.querySelectorAll("button.room-link")].find((button) =>
      button.textContent.includes("Bobby"),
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
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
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
    (await open("beta", "Pin Chat", true)).click();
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
    render(null, tests);
    mount();
    await until(() => tests.querySelector(".pinned-chats-heading"));
    await sleep(100);
    (await open("beta", "Remove from pinned")).click();
    await until(() => !tests.querySelector(".pinned-chats-heading"));
    check(
      rows()[0] === findRow("gamma") &&
        getComputedStyle(findRow("gamma"), "::before").blockSize !== "1px",
      "unpinning restores ordinary unread priority",
    );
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
      viewport.scrollTop > 0 && !viewport.hasAttribute("data-short-chat-list"),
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
  const touch = (element, type, x, otherTarget) => {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "touches", {
      value: [
        ...(x === undefined
          ? []
          : [{ clientX: x, clientY: 100, target: element }]),
        ...(otherTarget ? [{ target: otherTarget }] : []),
      ],
    });
    element.dispatchEvent(event);
  };
  const swipe = async (
    name,
    delta,
    offset,
    ready,
    { end = "touchend", interruptReturn = false, startX = 150 } = {},
  ) => {
    const track = row(name).querySelector(".chat-swipe-track");
    const action = delta > 0 ? "read" : "unread";
    const shape = track.querySelector(
      `[data-action="${action}"] .chat-action-shape`,
    );
    check(
      track.scrollLeft === 64 &&
        !track.hasAttribute("data-chat-swipe-settling") &&
        getComputedStyle(shape).fill === "none",
      "the scroll track rests on the chat and its action starts outlined",
    );
    track.style.scrollSnapType = "none";
    touch(track, "touchstart", startX);
    touch(track, "touchmove", startX + delta);
    track.scrollLeft = offset;
    track.dispatchEvent(new Event("scroll"));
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
    touch(track, end);
    check(
      reads.length === beforeRelease &&
        track.hasAttribute("data-chat-swipe-settling") &&
        badge(name) === previousBadge &&
        dot(name) === previousDot &&
        track.scrollLeft === offset,
      "releasing a swipe starts the return before mutating the chat",
    );
    track.style.removeProperty("scroll-snap-type");
    track
      .querySelector(".room-link")
      .dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }),
      );
    check(!location.hash, "a swipe does not open the conversation");
    if (interruptReturn) {
      touch(track, "touchstart", 150);
      touch(track, "touchmove", 215);
      track.style.scrollSnapType = "none";
      track.scrollLeft = 8;
      await sleep(550);
      check(
        reads.length === beforeRelease && track.scrollLeft === 8,
        "a second touch can interrupt the return without applying an action",
      );
      touch(track, "touchend", undefined, row("alpha"));
      track.style.removeProperty("scroll-snap-type");
    }
    await until(
      () =>
        track.scrollLeft === 64 &&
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
    await swipe("alpha", 55, 10, false);
    await swipe("beta", -65, 120, false);
    check(
      badge("beta")?.textContent === "2",
      "swiping left on unread leaves its count intact",
    );
    await swipe("beta", 55, 10, false, { startX: 8 });
    check(
      reads.length === 0 && badge("beta")?.textContent === "2",
      "a swipe from the browser edge never acknowledges messages",
    );
    await swipe("beta", 55, 10, true, { end: "touchcancel" });
    check(
      reads.length === 0,
      "cancelling the gesture cannot acknowledge messages",
    );
    await swipe("beta", 55, 10, true, { interruptReturn: true });
    await until(() => !badge("beta"));
    check(
      JSON.stringify(reads) === JSON.stringify([["beta", 6]]),
      "swiping right acknowledges the latest received message without opening the chat",
    );
    await swipe("beta", -55, 118, true);
    await until(() => dot("beta"));
    check(
      reorderOffsets
        .get("gamma,alpha,beta")
        ?.every((offset) => offset === 64) &&
        reorderOffsets
          .get("beta,gamma,alpha")
          ?.every((offset) => offset === 64),
      "marking a chat read and then unread keeps each swipe track centered on reorder",
    );
    await selectRead("beta");
    await until(() => !dot("beta"));
    readGate = deferred();
    await selectRead("gamma");
    await selectRead("gamma");
    check(
      reads.filter(([view]) => view === "gamma").length === 1 &&
        !tests.querySelector(".sidebar [role=status]").textContent,
      "repeating a pending read shares the request and waits to report success",
    );
    readGate.resolve();
    await until(() => !badge("gamma"));
    const track = row("beta").querySelector(".chat-swipe-track");
    track.style.scrollSnapType = "none";
    track.scrollLeft = 0;
    track.dispatchEvent(new Event("scroll"));
    await until(
      () =>
        track.scrollLeft === 64 &&
        !track.hasAttribute("data-chat-swipe-settling"),
    );
    track.style.removeProperty("scroll-snap-type");
    check(
      JSON.stringify(reads) ===
        JSON.stringify([
          ["beta", 6],
          ["gamma", 6],
        ]) && !location.hash,
      "the long-press action clears a manual mark or acknowledges real unread messages",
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

await test("conversation info follows history and saves the selected scope", async () => {
  const url = location.href;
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
        display_names: { bob: "Room Bob" },
        permissions: [
          "r:member.list",
          "x:room.rename",
          "w:account.color.own",
          "w:account.displayname.own",
        ],
        commands: [
          {
            name: "/room",
            usage: "/room rename #name new-name",
            description: "Manage rooms",
            section: "rooms",
            admin: false,
            console: false,
          },
        ],
        members: ["bob", "alice"],
        messages: [],
        is_member: true,
      },
    ],
  };
  let snapshot = state;
  const patches = [];
  let nextNotificationWrite;
  let values = state.preferences;
  const save = async (patch, initialize) => {
    if (!initialize) patches.push(patch);
    const pending = nextNotificationWrite;
    nextNotificationWrite = undefined;
    if (pending) await pending;
    values = Object.fromEntries(
      Object.entries(
        initialize ? { ...patch, ...values } : { ...values, ...patch },
      ).filter(([, value]) => value !== null),
    );
    return { values, sync: { instance: "info", revision: patches.length } };
  };
  await connectPreferences("conversation-info-fixture", save);
  api.preferences = save;
  const originalSetDisplayName = api.setDisplayName;
  const originalColor = api.color;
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
    pane()?.querySelector("h1")?.textContent === "Room info";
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
    trigger().click();
    await until(
      () => pane() && document.activeElement === pane().querySelector("h1"),
    );
    const infoClose = pane().querySelector(
      'button[aria-label="Close room info"]',
    );
    check(
      onHeaderCenter(infoClose) &&
        onHeaderCenter(pane().querySelector("h1")) &&
        (!navigationToggle || onHeaderCenter(navigationToggle)),
      `opening Room info keeps the controls on the chat header center line (${chatHeaderCenter}, ${centerY(infoClose)}, ${centerY(pane().querySelector("h1"))}, ${navigationToggle ? centerY(navigationToggle) : "mobile"})`,
    );
    check(
      tests.querySelector("main.conversation").inert,
      "covered chat is inert",
    );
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
    memberContact("bob").click();
    await until(contactInfo);
    check(
      pane().querySelector("h2")?.textContent === "Bobby" &&
        pane().textContent.includes("@bob · Online") &&
        !document.querySelector(".user-card") &&
        document.activeElement === pane().querySelector("h1"),
      "a member row opens Contact info with the global display name and focuses its heading",
    );
    const contactHero = pane().querySelector(".conversation-info-hero");
    check(
      parseFloat(getComputedStyle(contactHero).paddingBlockStart) ===
        roomPadding && roomPadding <= 28,
      "Room info and Contact info share the compact top padding",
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
          contactHero.querySelector('[role="status"]').textContent === "Copied",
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
    await until(contactInfo, () => `after Back from Message: ${location.hash}`);
    row("Notifications").click();
    await until(replies);
    pane().querySelector('button[aria-label="Back to info"]').click();
    await until(contactInfo);
    pane().querySelector('button[aria-label="Back to room info"]').click();
    await until(overview);
    check(
      document.activeElement === memberContact("bob"),
      "Back to room info restores focus to the member row",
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
        !row("Pin in chats"),
      "your own contact opens without requiring an existing direct chat",
    );
    history.back();
    await until(overview);
    const memberActions =
      memberContact("alice").parentElement.querySelector(".chat-row-more");
    memberActions.focus();
    memberActions.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    const memberMenu = () =>
      document.querySelector('[aria-label="Member actions"]');
    await until(() => memberMenu()?.contains(document.activeElement));
    check(
      memberMenu().querySelectorAll("button").length === 1 &&
        memberMenu().querySelector("button").textContent === "Message" &&
        !document.querySelector(".user-card"),
      "the chevron opens a Message-only menu instead of the profile",
    );
    memberMenu().querySelector("button").click();
    await until(
      () => !pane() && location.hash.includes("room=%40direct%3Aalice"),
    );
    composer.value = "A note to myself";
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => !tests.querySelector(".composer .send-button").disabled);
    tests.querySelector(".composer .send-button").click();
    const selfSend = () =>
      frames.find(({ text }) => text === "/tell alice A note to myself");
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
    row("Exit group").click();
    await until(() => exitDialog().open);
    check(
      exitDialog().textContent.includes("Transfer ownership") &&
        !exitDialog().querySelector('button[value="exit"]'),
      "owners must transfer ownership before exiting",
    );
    exitDialog().querySelector('button[value="cancel"]').click();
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
    nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length);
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
    check(nameColors.length === 0, "choosing a swatch previews without saving");
    const chosenSwatch = colorPicker().querySelector(
      'button[aria-pressed="true"]',
    );
    check(
      getComputedStyle(chosenSwatch).outlineStyle === "solid",
      "the selected swatch uses the original outline",
    );
    button("Save name color").click();
    await until(() => nameColors.length === 1 && editColor() && !colorPicker());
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
      !pane().querySelector(".conversation-settings-page .account-summary") &&
        notificationRows.some(
          (label) => label.textContent === "@all mentions",
        ) &&
        notificationRows.some(
          (label) =>
            label.textContent === "Exclude bot messages except replies to you",
        ) &&
        notificationRows.every((label) => {
          const text = label.querySelector("span").getBoundingClientRect();
          const input = label
            .querySelector('input[type="checkbox"]')
            .getBoundingClientRect();
          return text.right <= input.left;
        }),
      "notification settings show only labeled rows with right-aligned checkboxes",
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
    const editRoom = hero.querySelector('button[aria-label="Edit room name"]');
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
          (icon) => parseFloat(getComputedStyle(icon).width) === scaledPenSize,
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
    await until(
      () =>
        frames.some((frame) => frame.text === `/room rename #alpha ${renamed}`),
      () =>
        JSON.stringify({
          frames,
          error: pane().querySelector('[role="alert"]')?.textContent,
        }),
    );
    const request = frames.find(
      (frame) => frame.text === `/room rename #alpha ${renamed}`,
    );
    check(
      request.room === "alpha",
      "rename uses the selected room's command scope",
    );
    socket.receive({ kind: "notice", id: request.id, text: "Room renamed." });
    socket.receive({ ...state, rooms: [{ ...state.rooms[0], name: renamed }] });
    await until(
      () => pane()?.querySelector("h2")?.textContent === `#${renamed}`,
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
    check(!row("Appearance") && !row("Exit group"), "DM omits room-only rows");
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
    snapshot = { ...state, rooms: [{ ...state.rooms[0], owner: "bob" }] };
    mount();
    await until(overview);
    await until(() => tests.querySelector(".connection.online"));
    const leaveFrame = () => frames.find(({ text }) => text === "/room leave");
    row("Exit group").click();
    await until(
      () =>
        exitDialog().querySelector('button[value="exit"]') && exitDialog().open,
    );
    exitDialog().querySelector('button[value="cancel"]').click();
    await until(() => !exitDialog().open && exitDialog().returnValue === "");
    check(!leaveFrame(), "cancelling does not leave the group");
    row("Exit group").click();
    exitDialog().querySelector('button[value="exit"]').click();
    await until(leaveFrame, () =>
      JSON.stringify({
        open: exitDialog().open,
        result: exitDialog().returnValue,
        error: pane().querySelector('[role="alert"]')?.textContent,
      }),
    );
    check(
      leaveFrame().room === "alpha",
      "confirming leaves the selected group",
    );
    socket.receive({
      kind: "notice",
      id: leaveFrame().id,
      text: "Left #alpha.",
    });
    socket.receive({ ...state, rooms: [] });
    await until(
      () => !pane() && !new URLSearchParams(location.hash.slice(1)).has("info"),
    );
  } finally {
    render(null, tests);
    window.WebSocket = Socket;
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
      CSS.supports("selector(:active-view-transition-type(mobile-forward))") &&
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
      const icon = row.querySelector(".chat-row-icon").getBoundingClientRect();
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
      Object.defineProperty(PopStateEvent.prototype, "hasUAVisualTransition", {
        configurable: true,
        get: () => true,
      });
      try {
        history.back();
        await until(() => conversation.inert && location.hash === "#tab=files");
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
        () => document.activeElement === tests.querySelector(".room-title h1"),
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
      await until(() => tests.querySelector(".settings-dialog")?.open);
      await checkMotion("forward");
      const settings = tests.querySelector(".settings-dialog");
      const title = settings.querySelector("#settings-title");
      check(
        document.activeElement === title &&
          getComputedStyle(title).outlineStyle === "none",
        "Settings opens with focus on its static title and no focus ring",
      );
      const layout = settings.getBoundingClientRect();
      const sections = settings.querySelector(".settings-navigation");
      check(
        layout.width === innerWidth,
        "mobile settings take the full viewport width",
      );
      check(
        !settings.querySelector(".settings-content"),
        "settings start at the section list",
      );
      sections.querySelector("button").click();
      await until(() => document.activeElement?.id === "settings-title");
      await checkMotion("forward");
      check(
        getComputedStyle(sections).display === "none",
        "a section takes the full page",
      );
      check(
        settings.querySelector(".settings-content")?.getBoundingClientRect()
          .width > 0,
        "the selected section is visible",
      );
      check(
        location.hash.includes("settings=account"),
        "Settings sections have a history entry",
      );
      await traverseHistory(
        "back",
        () => !settings.querySelector(".settings-content"),
      );
      check(
        location.hash.includes("settings=index"),
        "browser Back returns to the Settings index",
      );
      await traverseHistory("forward", () =>
        settings.querySelector(".settings-content"),
      );
      settings.querySelector(".settings-back").click();
      await until(
        () => document.activeElement === sections.querySelector("button"),
      );
      await checkMotion("back");
      await traverseHistory(
        "back",
        () => !tests.querySelector(".settings-dialog"),
      );
      await traverseHistory(
        "forward",
        () => tests.querySelector(".settings-dialog")?.open,
      );
      tests.querySelector(".settings-navigation button").click();
      await until(() => tests.querySelector(".settings-back"));
      await checkMotion("forward");
      tests.querySelector(".settings-close").click();
      await until(() => !tests.querySelector(".settings-dialog"));
      await checkMotion("back");
      check(
        conversation.inert && getComputedStyle(list).display !== "none",
        "closing settings returns to the conversation list",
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
          document.activeElement !== tests.querySelector(".composer textarea"),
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
            roomOpened("beta") && captures.length === 2 && captures[1].skipped,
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

await test("bot activity names the bot and keeps its draft out of the live region", async () => {
  const { BotProgress } = await import("../../src/components/BotProgress.tsx");
  const { NameColorContext } =
    await import("../../src/components/NameColorContext.ts");
  const { DisplayNamesContext } =
    await import("../../src/components/DisplayNamesContext.ts");
  const expires = Date.now() / 1000 + 30;
  render(
    h(
      NameColorContext.Provider,
      { value: { helper: "blue" } },
      h(
        DisplayNamesContext.Provider,
        { value: { helper: "Helper" } },
        h(BotProgress, {
          avatars: {},
          activities: [
            {
              kind: "activity",
              conversation_id: "lobby",
              account_id: "bot-1",
              username: "helper",
              state: "working",
              expires,
              draft: Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join(
                "\n",
              ),
            },
            {
              kind: "activity",
              conversation_id: "lobby",
              account_id: "bot-2",
              username: "scribe",
              state: "working",
              expires,
            },
          ],
        }),
      ),
    ),
    tests,
  );
  check(
    tests.querySelectorAll(".bot-activity").length === 2,
    "one row per bot",
  );
  check(
    tests.querySelector(".bot-activity-name")?.textContent === "Helper",
    "the display name identifies the bot",
  );
  check(
    tests
      .querySelector(".bot-activity-name")
      ?.getAttribute("data-name-color") === "blue",
    "the bot name keeps its color",
  );
  const draft = tests.querySelector(".bot-activity-draft");
  check(
    draft?.getAttribute("aria-hidden") === "true",
    "streaming text stays out of the live region",
  );
  const panel = tests.querySelector(".bot-progress");
  check(
    panel.scrollHeight > panel.clientHeight,
    "long drafts overflow the capped panel",
  );
  await until(() => panel.tabIndex === 0);
  panel.scrollTop = panel.scrollHeight;
  check(panel.scrollTop > 0, "the overflowed panel can scroll");
  const name = tests.querySelector(".bot-activity-name");
  const status = tests.querySelector(".bot-activity-state");
  panel.style.setProperty("--chat-font-size", "20px");
  check(
    getComputedStyle(name).fontSize === "17.5px" &&
      getComputedStyle(name).fontSize === getComputedStyle(status).fontSize &&
      getComputedStyle(status).fontSize === getComputedStyle(draft).fontSize,
    "bot status text scales below the configured message size",
  );
  check(
    getComputedStyle(draft).backgroundColor === "rgba(0, 0, 0, 0)" &&
      getComputedStyle(draft).borderBlockStartWidth === "0px",
    "the draft has no background or border",
  );
  check(
    !tests.querySelector(".bot-activity img"),
    "bot status renders no avatar",
  );
  check(
    Math.abs(
      name.getBoundingClientRect().left - draft.getBoundingClientRect().left,
    ) < 1 && getComputedStyle(draft).textAlign === "left",
    "the bot name and draft text share a left edge",
  );
  check(
    tests.querySelectorAll(".bot-activity-draft").length === 1,
    "only a drafting bot previews text",
  );
  check(
    tests
      .querySelectorAll(".bot-activity")[1]
      ?.querySelector(".bot-activity-state")?.textContent === "is working",
    "a bot without a draft keeps the working label",
  );
  check(
    tests.querySelector(".bot-progress")?.getAttribute("role") === "status",
    "progress remains a status region",
  );
  render(null, tests);
});

await libraryRegressions({ test, tests, until, check, sleep, empty });

document.querySelector("#results").textContent = JSON.stringify(
  results,
  null,
  2,
);
window.browserTestResults = results;
