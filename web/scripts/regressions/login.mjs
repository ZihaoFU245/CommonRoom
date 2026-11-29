import { LoginServerSettings } from "../../src/components/LoginServerSettings.tsx";
import { savedServerUrl, saveServerUrl } from "../../src/api/server.ts";
import { h, render } from "preact";
import {
  mobileLayout,
  prefersManualTextInput,
} from "../../src/features/preferences/inputFocus.ts";
import { Login } from "../../src/components/Login.tsx";
import { api } from "../../src/api/client.ts";
import { tests, sleep, check, until, test, empty } from "./harness.mjs";

export async function loginRegressions() {
  const serverSettingsFocus = () =>
    tests.querySelector(
      prefersManualTextInput() ? ".login-server-card" : "#login-server-url",
    ) === document.activeElement;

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
      check(
        tests.querySelector("#password").value === "",
        "Password is cleared",
      );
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
        Math.abs(
          settled.top + origin[1] - (gearRect.top + gearRect.height / 2),
        ) < 2,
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
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await until(() => tests.querySelector('[role="alert"]'));
      check(savedServerUrl() === original, "invalid URLs are not saved");
      input.value = "chat.example.com/server";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(30);
      tests
        .querySelector("form")
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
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
        h(
          "div",
          { class: "reply-composer" },
          h("button", null, "Cancel reply"),
        ),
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
          bounds(settings).top >= top &&
            bounds(settings).bottom <= top + height,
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
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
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
}
