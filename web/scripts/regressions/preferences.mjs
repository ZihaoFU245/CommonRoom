import { api } from "../../src/api/client.ts";
import { AppearanceSettings } from "../../src/components/settings/AppearanceSettings.tsx";
import {
  connectPreferences,
  disconnectPreferences,
  receivePreferences,
  flushPreferences,
} from "../../src/features/preferences/account.ts";
import {
  useBotStatus,
  useChatPreferences,
} from "../../src/hooks/useChatPreferences.ts";
import { useTheme } from "../../src/hooks/useTheme.ts";
import { useExternalAvatars } from "../../src/hooks/useExternalAvatars.ts";
import { h, render } from "preact";
import { Composer } from "../../src/components/Composer.tsx";
import { useRef, useState } from "preact/hooks";
import { useCommandComposer } from "../../src/hooks/useCommandComposer.ts";
import { UserProfile } from "../../src/components/UserProfile.tsx";
import { ConsoleOutput } from "../../src/components/ConsoleOutput.tsx";
import { defaultSeeds } from "../../src/features/preferences/palette.ts";
import { applyAppearance } from "../../src/features/preferences/appearance.ts";
import {
  tests,
  sleep,
  check,
  until,
  deferred,
  probe,
  test,
  empty,
} from "./harness.mjs";

export async function preferencesRegressions() {
  await test("Page title input keeps its focus border inside the field", async () => {
    let libraryRequests = 0;
    api.library = async () => {
      libraryRequests++;
      throw new Error("Unexpected sticker library request");
    };
    function PreferencesCase() {
      return h(UserProfile, {
        state: empty,
        screen: "preferences",
        heading: useRef(null),
      });
    }

    render(h(PreferencesCase), tests);
    const edit = () => tests.querySelector('[aria-label="Edit page title"]');
    await until(edit);
    edit().click();
    const field = () => tests.querySelector("#page-title");
    await until(field);
    check(
      libraryRequests === 0,
      "Preferences skips the sticker library request",
    );
    const input = field();
    input.focus();
    check(
      document.activeElement === input && input.matches(":focus-visible"),
      "the open editor has a visibly focused text field",
    );
    const focused = getComputedStyle(input);
    const width = Number.parseFloat(focused.outlineWidth);
    const offset = Number.parseFloat(focused.outlineOffset);
    check(
      focused.outlineStyle === "solid" && width > 0 && offset + width <= 0,
      `the focus indicator stays inside the field (width ${width}px, offset ${offset}px)`,
    );
    edit().focus();
    check(
      getComputedStyle(input).outlineStyle === "none",
      "the input focus indicator clears when focus returns to the pencil",
    );
  });

  await test("settings panel switches clear credentials and ignore late account results", async () => {
    const pending = deferred(),
      changes = [];
    const originalTitle = document.title;
    const savedTitle = localStorage.getItem("commonroom-page-title");
    const state = {
      ...empty,
      account_access: {
        id: "alice-id",
        commands: [],
        permissions: ["w:account.rename.own", "w:account.password.own"],
      },
    };
    api.changePassword = (oldPassword, newPassword) => {
      changes.push({ oldPassword, newPassword });
      return pending.promise;
    };
    const props = {
      state,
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
        (button) =>
          (button.getAttribute("aria-label") ?? button.textContent.trim()) ===
          text,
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
      return h(UserProfile, {
        ...props,
        screen,
        heading: useRef(null),
        onOpenPage: setScreen,
        onBack: () => setScreen("index"),
      });
    }
    async function openSection(text) {
      const back = tests.querySelector('[aria-label="Back to profile"]');
      if (back) {
        back.click();
        await until(
          () => !tests.querySelector('[aria-label="Back to profile"]'),
        );
      }
      click(text);
    }
    render(h(SettingsCase), tests);
    try {
      await until(() => tests.querySelector("#user-profile"));
      await openSection("Security");
      await until(() => tests.querySelector("#markdown-html-description"));
      check(
        !tests.querySelector('[aria-label="Change password"]'),
        "password changes belong to Account",
      );
      await openSection("Account");
      await until(() => tests.querySelector('[aria-label="Change password"]'));
      click("Change password");
      await until(() => tests.querySelector("#account-old-password"));
      type("account-old-password", "old");
      type("account-new-password", "new");
      type("account-confirm-password", "new");
      await sleep(30);
      tests
        .querySelector("#account-password-editor")
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await until(() => changes.length === 1);
      check(
        changes[0].oldPassword === "old" && changes[0].newPassword === "new",
        "the password form supplies the two fields to the account API",
      );
      await openSection("Appearance");
      await until(() => tests.querySelector("#chat-font-size"));
      pending.resolve({ ok: true });
      await sleep(50);
      await openSection("Account");
      await until(() => tests.querySelector('[aria-label="Change password"]'));
      check(
        !tests.textContent.includes("Password changed."),
        "late results cannot enter a replacement panel",
      );
      click("Change password");
      await until(() => tests.querySelector("#account-old-password"));
      check(
        [...tests.querySelectorAll('input[type="password"]')].every(
          (input) => input.value === "",
        ),
        "credentials must clear when leaving Account",
      );
      type("account-old-password", "draft");
      click("Edit username");
      await until(() => tests.querySelector("#account-name"));
      click("Change password");
      await until(() => tests.querySelector("#account-old-password"));
      check(
        tests.querySelector("#account-old-password").value === "",
        "switching editors clears the password draft",
      );
      click("Edit username");
      await until(() => tests.querySelector("#account-name"));
      await openSection("Appearance");
      await until(() => tests.querySelector("#chat-font-size"));
      await openSection("Account");
      await until(() => tests.querySelector('[aria-label="Edit username"]'));
      check(
        !tests.querySelector("#account-name"),
        "account editor closes on tab changes",
      );
      await openSection("Preferences");
      await until(() => tests.querySelector('[aria-label="Edit page title"]'));
      check(!tests.querySelector("#page-title"), "page title starts collapsed");
      click("Edit page title");
      await until(() => tests.querySelector("#page-title"));
      type("page-title", "Discard this draft");
      click("Cancel");
      await until(() => !tests.querySelector("#page-title"));
      check(document.title === originalTitle, "cancelling preserves the title");
      click("Edit page title");
      await until(() => tests.querySelector("#page-title"));
      type("page-title", "  My chat tab  ");
      click("Save title");
      await until(() => document.title === "My chat tab");
      await until(() => !tests.querySelector("#page-title"));
      check(
        tests.querySelector(".profile-title-row p")?.textContent ===
          "My chat tab",
        "the collapsed row displays the saved title",
      );
      await openSection("Appearance");
      await until(() => tests.querySelector("#chat-font-size"));
      await openSection("Preferences");
      await until(() => tests.querySelector('[aria-label="Edit page title"]'));
      click("Edit page title");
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
      pending.resolve({ ok: true });
      render(null, tests);
    }
  });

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
      const themeGroup = tests.querySelector(
        '[aria-labelledby="appearance-theme-label"]',
      );
      check(
        !themeGroup.querySelector("#palette-base"),
        "custom colors are hidden in System",
      );
      tests.querySelector('[value="custom"]').click();
      await until(() => tests.querySelector("#palette-base"));
      check(
        themeGroup.querySelector("#palette-base") &&
          themeGroup.querySelector("#palette-accent"),
        "Surface and Accent are inside Theme",
      );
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
      check(
        state.values["palette.base"] === "#123abc",
        "valid full color syncs",
      );
      input.value = "#abc";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(30);
      input.blur();
      await flushPreferences();
      check(
        state.values["palette.base"] === "#aabbcc",
        "short color expands before syncing on blur",
      );
      check(input.value === "#aabbcc", "blur displays the normalized color");
      const sidebar = tests.querySelector("#palette-sidebar");
      const automatic = tests.querySelector(
        '[aria-label="Use automatic sidebar color"]',
      );
      const sidebarBounds = sidebar.getBoundingClientRect();
      const autoBounds = automatic.getBoundingClientRect();
      check(
        autoBounds.left >= sidebarBounds.right &&
          Math.abs(
            autoBounds.top +
              autoBounds.bottom -
              (sidebarBounds.top + sidebarBounds.bottom),
          ) < 2,
        "Auto stays beside the sidebar hex field",
      );
      const autoColor = sidebar.value;
      sidebar.focus();
      sidebar.blur();
      await flushPreferences();
      check(
        state.values["palette.sidebar"] === undefined,
        "viewing the automatic sidebar never saves an override",
      );
      const edit = (selector, value) => {
        const control = tests.querySelector(selector);
        control.value = value;
        control.dispatchEvent(new Event("input", { bubbles: true }));
      };
      edit("#palette-sidebar", "#12");
      await until(() => !automatic.disabled);
      automatic.click();
      await until(() => sidebar.value === autoColor && automatic.disabled);
      edit("#palette-sidebar", "#dce6ef");
      edit("#palette-text-tone", "12");
      edit("#palette-border-strength", "83");
      await flushPreferences();
      check(
        state.values["palette.sidebar"] === "#dce6ef" &&
          state.values["palette.text_tone"] === "12" &&
          state.values["palette.border_strength"] === "83",
        "rapid adjustments sync independently",
      );
      await until(
        () =>
          document.documentElement.style.getPropertyValue("--sidebar") ===
          "#dce6ef",
      );
      automatic.click();
      await flushPreferences();
      await until(() => automatic.disabled);
      check(
        state.values["palette.sidebar"] === "auto",
        "Auto restores the generated sidebar",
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
          document.documentElement.style.getPropertyValue(
            "--chat-font-size",
          ) === "23px",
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
        tests.querySelector("section").getBoundingClientRect().width <=
          width + 1,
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

  await test("account save errors preserve drafts and remain visible until a successful retry", async () => {
    const { AccountEditor } =
      await import("../../src/components/settings/AccountEditor.tsx");
    const state = {
      ...empty,
      account_access: {
        ...empty.account_access,
        commands: [],
        permissions: ["w:account.rename.own", "w:account.password.own"],
      },
    };
    let error = "Username already exists.";
    let network = false;
    api.renameAccount = async (name) => {
      check(
        name === "new-name",
        "the typed rename receives the submitted name",
      );
      if (network)
        throw new Error("Disconnected. Wait for the connection to recover.");
      if (error) throw new Error(error);
      return { ok: true };
    };
    api.changePassword = async () => {
      throw new Error(error);
    };
    const props = { state };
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
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
    submit();
    await until(
      () => tests.querySelector('[role="alert"]')?.textContent === error,
    );
    check(
      input.value === "new-name",
      "server rejection retains the name draft",
    );
    error = "Storage unavailable; rename was not applied.";
    submit();
    await until(
      () =>
        tests.querySelector('[role="alert"]')?.textContent ===
        "Couldn't save your changes right now. Please try again.",
    );
    network = true;
    submit();
    await until(() =>
      tests
        .querySelector('[role="alert"]')
        ?.textContent.includes("Disconnected"),
    );
    check(
      input.value === "new-name",
      "network rejection retains the name draft",
    );
    network = false;
    error = "";
    submit();
    await until(() => !tests.querySelector("#account-name"));
    check(
      tests.querySelector('[role="status"]').textContent ===
        "Username changed.",
      "successful retry closes the editor and reports confirmation",
    );
    render(null, tests);
    error = "Current password is incorrect.";
    render(h(AccountEditor, props), tests);
    tests.querySelector('[aria-label="Change password"]').click();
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
      () => tests.querySelector('[role="alert"]')?.textContent === error,
    );
    check(
      tests.querySelector("#account-new-password").value === "new",
      "rejected password saves preserve inputs for correction",
    );
  });
}
