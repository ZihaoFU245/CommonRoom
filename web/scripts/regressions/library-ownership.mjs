import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { createRef, h, render } from "preact";
import { useRef } from "preact/hooks";
import { UserProfile } from "../../src/components/UserProfile.tsx";
import { LibraryPicker } from "../../src/components/LibraryPicker.tsx";
import { ProfileStickers } from "../../src/components/ProfileStickers.tsx";
import { LibrarySourceContext } from "../../src/components/LibrarySourceContext.ts";
import { Composer } from "../../src/components/Composer.tsx";
import { ConsoleMessage } from "../../src/components/ConsoleMessage.tsx";
import { messageDate } from "../../src/features/conversation/messages.ts";
import { useMediaUploads } from "../../src/hooks/useMediaUploads.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { api, ApiError } from "../../src/api/client.ts";
import { serverBaseUrl } from "../../src/api/server.ts";
import {
  test,
  tests,
  until,
  check,
  sleep,
  empty,
  deferred,
} from "./harness.mjs";
import { id, sticker, page, click, manage } from "./library-fixtures.mjs";

function quotaProfile(account = empty.username, screen = "index") {
  return h(UserProfile, {
    state: { ...empty, username: account },
    screen,
    heading: createRef(),
  });
}

export async function libraryOwnershipRegressions() {
  await test("Settings sticker thumbnails keep their size while loading", async () => {
    const library = api.library;
    const load = httpImageCache.load;
    const worker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const pending = deferred();
    const bytes = new Blob(
      ['<svg xmlns="http://www.w3.org/2000/svg" width="180" height="90"/>'],
      { type: "image/svg+xml" },
    );
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: undefined,
      });
      api.library = async () => page([sticker]);
      httpImageCache.load = async () => {
        await pending.promise;
        return URL.createObjectURL(bytes);
      };
      render(
        h(ProfileStickers, { account: "sticker-size", heading: createRef() }),
        tests,
      );
      const thumbnail = () => tests.querySelector(".profile-sticker-thumbnail");
      await until(thumbnail);
      const tile = thumbnail();
      const before = tile.getBoundingClientRect();
      check(
        before.width > 0 && before.height === before.width,
        "Settings reserves a square before loading",
      );
      pending.resolve();
      await until(() => tile.querySelector("img")?.naturalWidth === 180);
      const after = tile.getBoundingClientRect();
      check(
        after.width === before.width && after.height === before.height,
        "a landscape sticker fits without reflow",
      );
    } finally {
      render(null, tests);
      api.library = library;
      httpImageCache.load = load;
      if (worker) Object.defineProperty(navigator, "serviceWorker", worker);
      else delete navigator.serviceWorker;
    }
  });

  await test("profile stickers manage owned items hidden from the picker", async () => {
    let owned = { ...sticker, saved: false, owner_count: 1 };
    const changes = [];
    api.library = async (view) => {
      check(view === "owned", "profile requests ownerships");
      return page(owned ? [owned] : []);
    };
    api.libraryChange = async (mediaId, action, source, confirmLast) => {
      changes.push({ mediaId, action, source, confirmLast });
      if (action === "save") owned = { ...owned, saved: true };
      else owned = null;
      return { ok: true };
    };
    render(
      h(ProfileStickers, {
        account: "profile-stickers-test",
        heading: createRef(),
      }),
      tests,
    );

    const stickerTrigger = () =>
      tests.querySelector(".profile-sticker-trigger");
    const action = (name) =>
      document.querySelector(
        `.message-action-menu button[aria-label="${name}"]`,
      );
    const openContextMenu = () =>
      stickerTrigger().dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 48,
          clientY: 72,
        }),
      );
    await until(stickerTrigger);
    check(
      !action("Delete wave.gif"),
      "sticker deletion is hidden until its menu opens",
    );
    stickerTrigger().click();
    const preview = () =>
      tests.querySelector("dialog.conversation-media-viewer[open]");
    await until(preview);
    check(
      preview().getAttribute("aria-label") === "wave.gif" &&
        !action("Delete wave.gif"),
      "a primary click previews the sticker without opening its action menu",
    );
    preview().close();
    await until(() => !tests.querySelector(".conversation-media-viewer"));

    stickerTrigger().focus();
    stickerTrigger().dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F10",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(
      () => action("Delete wave.gif"),
      () => "after Shift+F10",
    );
    await until(
      () => document.activeElement?.matches(".message-action-menu button"),
      () =>
        `active: ${document.activeElement?.tagName} ${document.activeElement?.getAttribute("aria-label")}`,
    );
    action("Delete wave.gif").click();
    await until(() => tests.querySelector("dialog[open]"));
    const confirmation = tests.querySelector("dialog[open]");
    check(changes.length === 0, "release waits for confirmation");
    confirmation.querySelector("button[type=submit]").click();
    await until(() => !tests.querySelector("dialog[open]"));
    check(changes.length === 0, "cancel keeps ownership");

    await until(() => !tests.querySelector("#profile-sticker-confirmation"));
    openContextMenu();
    await until(() => action("Save wave.gif to sticker picker"));
    action("Save wave.gif to sticker picker").click();
    await until(
      () =>
        changes.length === 1 &&
        stickerTrigger().getAttribute("aria-disabled") === "false",
    );
    check(changes[0]?.action === "save", "save adds the sticker to the picker");

    await until(() => !document.querySelector(".message-action-menu"));
    stickerTrigger().dispatchEvent(
      new PointerEvent("pointerdown", {
        pointerType: "touch",
        pointerId: 7,
        isPrimary: true,
        bubbles: true,
        clientX: 48,
        clientY: 72,
      }),
    );
    await until(
      () => action("Delete wave.gif"),
      () => "after press and hold",
    );
    stickerTrigger().dispatchEvent(
      new PointerEvent("pointerup", {
        pointerType: "touch",
        pointerId: 7,
        bubbles: true,
      }),
    );
    stickerTrigger().dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        detail: 1,
      }),
    );
    check(!preview(), "releasing a long press leaves the menu open");
    action("Delete wave.gif").click();
    await until(() => tests.querySelector("dialog[open]"));
    confirmation.querySelector("button[type=button]").click();
    await until(() => !tests.querySelector(".profile-sticker-grid"));
    check(
      changes[1]?.mediaId === id &&
        changes[1].action === "release_and_remove" &&
        changes[1].confirmLast,
      "confirmed release updates the owned list and the picker",
    );
  });

  await test("profile sticker management and quota share the owned GET", async () => {
    const calls = [];
    const pending = [];
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = (view) => {
      calls.push(view);
      return new Promise((resolve) => pending.push(() => resolve(page([]))));
    };
    render(quotaProfile("shared-library-page", "stickers"), tests);
    await until(() => pending.length > 0);
    check(
      calls.length === 1 && calls[0] === "owned",
      "both consumers share the owned request",
    );
    pending.shift()();
    await until(() => tests.querySelector(".library-quota"));
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => pending.length > 0);
    check(calls.length === 2, "both consumers share one fresh request");
    pending.shift()();
    await sleep(30);
  });

  await test("media library caches sticker pages by account and keeps loading inside the content", async () => {
    let waiting = [];
    const calls = [];
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = (view) => {
      calls.push(view);
      return new Promise((resolve) =>
        waiting.push(() => resolve(page([sticker]))),
      );
    };
    const mount = (account) =>
      render(
        h(LibraryPicker, { account, canSelect: true, select() {}, close() {} }),
        tests,
      );
    const flush = () => {
      for (const resolve of waiting) resolve();
      waiting = [];
    };
    mount("cache-test-a");
    click("Stickers");
    await until(() => waiting.length === 2);
    check(
      tests
        .querySelector(".library-content:not([inert])")
        .textContent.includes("Loading stickers") &&
        tests.querySelectorAll(".library-modes button").length === 2,
      "cache-miss loading stays inside content with the mode switch mounted",
    );
    check(
      !tests.querySelector(".library-grid"),
      "cold loading hides every media grid",
    );
    waiting.shift()();
    await sleep(30);
    check(
      !tests.querySelector(".library-grid") &&
        tests.textContent.includes("Loading stickers"),
      "partial network responses cannot animate a half-loaded grid",
    );
    const bounds = {
      width: tests.querySelector("dialog").offsetWidth,
      height: tests.querySelector("dialog").offsetHeight,
    };
    flush();
    await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
    click("Emojis");
    await until(() =>
      tests.querySelector(".library-content:not([inert]) .emoji-grid"),
    );
    click("Stickers");
    await until(
      () =>
        tests.querySelector(
          '.library-content:not([inert]) [aria-label="Use wave.gif"]',
        ) &&
        !tests
          .querySelector(".library-content:not([inert])")
          .textContent.includes("Loading"),
    );
    await sleep(80);
    check(
      waiting.length === 0 && calls.length === 2,
      "fresh tab switches issue no GETs",
    );
    check(
      tests.querySelector('[aria-label="Use wave.gif"]') &&
        !tests
          .querySelector(".library-content:not([inert])")
          .textContent.includes("Loading"),
      "switching tabs displays fresh cached stickers",
    );
    flush();
    await sleep(20);
    render(null, tests);
    mount("cache-test-a");
    click("Stickers");
    await until(
      () =>
        tests.querySelector(
          '.library-content:not([inert]) [aria-label="Use wave.gif"]',
        ) &&
        !tests
          .querySelector(".library-content:not([inert])")
          .textContent.includes("Loading"),
    );
    await sleep(80);
    check(
      waiting.length === 0 && calls.length === 2,
      "fresh picker reopening issues no GETs",
    );
    check(
      tests.querySelector('[aria-label="Use wave.gif"]'),
      "reopening reuses the account's cached pages",
    );
    flush();
    await sleep(20);
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => waiting.length === 2);
    check(
      tests.querySelector('[aria-label="Use wave.gif"]'),
      "media invalidation retains displayed tiles during revalidation",
    );
    flush();
    await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
    const nextBounds = {
      width: tests.querySelector("dialog").offsetWidth,
      height: tests.querySelector("dialog").offsetHeight,
    };
    check(
      Math.abs(bounds.height - nextBounds.height) < 1 &&
        Math.abs(bounds.width - nextBounds.width) < 1,
      "loading does not resize the floating picker",
    );
    check(
      getComputedStyle(tests.querySelector(".library-content:not([inert])"))
        .scrollbarWidth === "none",
      "scrollbar is hidden while content remains scrollable",
    );
    render(null, tests);
    mount("cache-test-b");
    click("Stickers");
    await until(() => waiting.length === 2);
    check(
      !tests.querySelector('[aria-label="Use wave.gif"]'),
      "another account cannot reuse the first account's cache",
    );
    flush();
    await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
    check(
      calls.length === 6,
      "only cold mounts and invalidation fetch both sections",
    );
  });

  await test("media library quota preserves the displayed value during invalidation and reopens from account cache", async () => {
    let finish;
    api.library = async () => ({ ...page([]), usage: 800 });
    render(quotaProfile("quota-a"), tests);
    await until(() => tests.querySelector(".library-quota"));
    const quota = tests.querySelector(".library-quota");
    const fill = tests.querySelector(".library-quota-fill");
    const track = tests.querySelector(".library-quota-track");
    check(
      track.dataset.used === "true" &&
        getComputedStyle(track, "::after").width === "3px" &&
        track.getAttribute("aria-valuenow") === "800",
      "nonzero usage has a visible marker with an exact accessible value",
    );
    api.library = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => finish);
    check(
      tests.querySelector(".library-quota") === quota &&
        quota.title.includes("800 /"),
      "invalidation preserves the quota widget and last value",
    );
    finish({ ...page([]), usage: 1500 });
    await until(() => quota.title.includes("1,500 /"));
    check(
      tests.querySelector(".library-quota-fill") === fill &&
        fill.style.transform === "scaleX(0.15)" &&
        getComputedStyle(fill).transitionProperty === "transform",
      "the same bar animates to the new usage",
    );
    render(null, tests);
    finish = undefined;
    render(quotaProfile("quota-a"), tests);
    check(
      tests.querySelector(".library-quota").title.includes("1,500 /"),
      "reopening instantly displays the last cached usage",
    );
    await sleep(100);
    check(finish === undefined, "fresh quota reopening skips the network");
    render(null, tests);
    render(quotaProfile("quota-b"), tests);
    check(
      !tests.querySelector(".library-quota"),
      "a different account never sees the cached quota",
    );
  });

  await test("media library capsule acquires ownership with themed circular controls and preserves errors", async () => {
    let item = { ...sticker, owned: false, owner_count: 1 };
    let failure = true;
    const actions = [];
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) =>
      page(view === "owned" && !item.owned ? [] : [item]);
    api.libraryChange = async (_id, action) => {
      actions.push(action);
      if (failure) throw new ApiError(400, "Account media quota reached.");
      if (action === "acquire") item = { ...item, owned: true, owner_count: 2 };
      return { ok: true };
    };
    render(
      h(LibraryPicker, {
        account: "acquire-test",
        canSelect: true,
        select() {},
        close() {},
      }),
      tests,
    );
    await manage();
    await until(() => tests.querySelector('[aria-label="Acquire wave.gif"]'));
    tests.querySelector(".library-edit").click();
    const capsule = tests.querySelector(".library-sticker-actions");
    await until(() => !capsule.inert);
    const controls = [...capsule.querySelectorAll("button")];
    check(
      controls.length === 2 &&
        controls[0].classList.contains("library-remove-sticker") &&
        controls[1].classList.contains("library-acquire-sticker"),
      "ellipse places remove on the left and acquire on the right",
    );
    for (const theme of ["light", "dark"]) {
      const previous = document.documentElement.getAttribute("data-theme");
      document.documentElement.setAttribute("data-theme", theme);
      controls[0].focus();
      await until(() => getComputedStyle(capsule).opacity === "1");
      const style = getComputedStyle(capsule);
      const bounds = capsule.getBoundingClientRect();
      const circle = controls[0].getBoundingClientRect();
      check(
        bounds.width > bounds.height &&
          parseFloat(style.borderRadius) >= bounds.height / 2 &&
          Math.abs(circle.width - circle.height) < 1 &&
          style.opacity === "1",
        `${theme} capsule is an ellipse with circular keyboard-accessible buttons: ${JSON.stringify({ width: bounds.width, height: bounds.height, circleWidth: circle.width, circleHeight: circle.height, opacity: style.opacity, focused: document.activeElement === controls[0], focusVisible: controls[0].matches(":focus-visible"), inert: capsule.inert })}`,
      );
      check(
        style.backgroundColor ===
          getComputedStyle(tests.querySelector(".library-picker"))
            .backgroundColor,
        `${theme} capsule uses the themed picker surface`,
      );
      if (previous === null)
        document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", previous);
    }
    check(
      controls[1].title.includes("800") && !controls[1].disabled,
      "acquisition advertises its full storage charge",
    );
    click("Acquire wave.gif");
    await until(
      () =>
        tests.textContent.includes("Account media quota reached.") &&
        tests.querySelector('[aria-label="Acquire wave.gif"]') &&
        !tests.querySelector('[aria-label="Acquire wave.gif"]').disabled,
    );
    check(
      !item.owned &&
        !tests.querySelector('[aria-label="Acquire wave.gif"]').disabled,
      "quota failure preserves ownership and permits retry",
    );
    failure = false;
    click("Acquire wave.gif");
    await until(() => !tests.querySelector('[aria-label="Acquire wave.gif"]'));
    check(
      actions.join(",") === "acquire,acquire" &&
        tests
          .querySelector(".library-owned-actions")
          ?.querySelectorAll("button").length === 1,
      "successful acquisition replaces the capsule with a single remove button",
    );
    item = { ...item, available: false, owned: false };
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => !tests.querySelector('[aria-label="Remove wave.gif"]'));
    check(
      !tests.querySelector('[aria-label="Use wave.gif"]') &&
        !tests.textContent.includes("Media unavailable"),
      "a retired entry disappears without requiring manual removal",
    );
  });

  await test("media library removal handles borrowers owners and final-owner races", async () => {
    let item = { ...sticker, owned: false };
    let recent = true;
    const actions = [];
    let race = false;
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) =>
      page(
        (
          view === "owned"
            ? item.owned
            : view === "recent"
              ? recent
              : item.saved
        )
          ? [item]
          : [],
      );
    api.libraryChange = async (id, action, source, confirmed) => {
      actions.push({ id, action, source, confirmed });
      if (action === "release_and_remove" && race && !confirmed)
        throw new ApiError(409, "Final ownership changed");
      if (action === "release_and_remove") item = { ...item, owned: false };
      if (action === "remove" || action === "release_and_remove") {
        item = { ...item, saved: false };
        recent = false;
      }
      return { ok: true };
    };
    render(
      h(LibraryPicker, {
        account: "remove-test",
        canSelect: true,
        select() {
          throw new Error("Removing must not select a sticker");
        },
        close() {},
      }),
      tests,
    );
    await manage();
    await until(() => tests.querySelector('[aria-label="Remove wave.gif"]'));
    click("Remove wave.gif");
    await until(() => !tests.querySelector('[aria-label="Remove wave.gif"]'));
    check(
      actions.length === 1 && actions[0].action === "remove",
      "borrowers remove directly without releasing ownership",
    );
    item = { ...sticker };
    recent = true;
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => tests.querySelector('[aria-label="Remove wave.gif"]'));
    click("Remove wave.gif");
    await until(() => !tests.querySelector('[aria-label="Remove wave.gif"]'));
    check(
      actions.length === 2 && actions[1].action === "release_and_remove",
      "co-owners release ownership and remove the entry in one action",
    );
    item = { ...sticker, owner_count: 1 };
    recent = true;
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => tests.querySelector('[aria-label="Remove wave.gif"]'));
    const before = actions.length;
    click("Remove wave.gif");
    await until(() => tests.querySelector(".library-confirmation"));
    check(
      actions.length === before &&
        tests
          .querySelector("#library-confirmation-description")
          .textContent.trim() === "It will expire in 7d.",
      "known last owner sees the grace-period warning before any mutation",
    );
    const previousTheme = document.documentElement.getAttribute("data-theme");
    const confirmation = tests.querySelector(".library-confirmation");
    const picker = tests.querySelector(".library-picker");
    const palette = document.createElement("span");
    palette.style.cssText =
      "color:var(--accent-label);background:var(--accent)";
    confirmation.append(palette);
    try {
      for (const theme of ["light", "dark"]) {
        document.documentElement.setAttribute("data-theme", theme);
        const surface = getComputedStyle(confirmation);
        const keep = getComputedStyle(
          tests.querySelector(".library-confirmation-keep"),
        );
        check(
          surface.backgroundColor ===
            getComputedStyle(picker).backgroundColor &&
            surface.color === getComputedStyle(picker).color &&
            surface.borderTopColor === getComputedStyle(picker).borderTopColor,
          `confirmation follows the ${theme} picker surface and border`,
        );
        check(
          keep.color === getComputedStyle(palette).color &&
            keep.backgroundColor === getComputedStyle(palette).backgroundColor,
          `confirmation uses the ${theme} accent label contrast`,
        );
      }
    } finally {
      palette.remove();
      if (previousTheme === null)
        document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", previousTheme);
    }
    const popupBounds = tests
      .querySelector(".library-picker")
      .getBoundingClientRect();
    const confirmationBounds = tests
      .querySelector(".library-confirmation")
      .getBoundingClientRect();
    check(
      Math.abs(
        (confirmationBounds.top + confirmationBounds.bottom) / 2 -
          (popupBounds.top + popupBounds.bottom) / 2,
      ) < 2,
      "removal confirmation floats at the picker center",
    );
    check(
      tests.querySelector('[role="alertdialog"]') &&
        tests.querySelector(".library-content").inert,
      "confirmation is a labelled prompt with inert sticker content",
    );
    const button = (name) =>
      [...tests.querySelectorAll("button")].find(
        (button) => button.textContent.trim() === name,
      );
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => !tests.querySelector(".library-confirmation"));
    check(
      tests.querySelector(".library-picker"),
      "Escape cancels only the confirmation and keeps the picker open",
    );
    check(
      actions.length === before,
      "cancelling preserves ownership and the entry",
    );
    item = { ...sticker, filename: "race.gif" };
    race = true;
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(
      () =>
        tests.querySelector('[aria-label="Remove race.gif"]') &&
        !tests.querySelector('[aria-label="Remove race.gif"]').disabled,
    );
    click("Remove race.gif");
    await until(() => tests.querySelector(".library-confirmation"));
    check(
      actions.at(-1).action === "release_and_remove" &&
        !actions.at(-1).confirmed &&
        item.saved,
      "last-owner race preserves the entry until confirmation",
    );
    button("Remove sticker").click();
    await until(() => !tests.querySelector('[aria-label="Remove race.gif"]'));
    check(
      actions.at(-1).confirmed === true &&
        actions.at(-1).action === "release_and_remove",
      "confirmed removal releases final ownership and clears the entry in one action",
    );
  });

  await test("media library selection reuses an asset and cancellation preserves ownership", async () => {
    let allocations = 0;
    let abandonments = 0;
    let uploads;
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async () => page([sticker]);
    api.allocateMedia = async () => {
      allocations++;
      throw new Error("Unexpected upload");
    };
    api.abandonMedia = async () => {
      abandonments++;
      return { ok: true };
    };
    function Editor() {
      uploads = useMediaUploads("room-id");
      const input = useRef(null);
      return h(Composer, {
        account: "attachment-selection",
        mediaUpload: uploads,
        minimumComposerHeight: 40,
        actualComposerHeight: 40,
        hints: [],
        activeHint: 0,
        replyTarget: null,
        input,
        draft: "",
        pending: false,
        canWrite: true,
        startResize() {},
        moveResize() {},
        endResize() {},
        resizeComposer() {},
        acceptHint() {},
        cancelReply() {},
        send(event) {
          event.preventDefault();
        },
        edit() {},
        keydown() {},
        selectCaret() {},
      });
    }
    render(h(Editor), tests);
    await until(() => uploads.enabled);
    tests.querySelector('[aria-label="Open media library"]').click();
    await until(() => tests.querySelector('[aria-label="Stickers"]'));
    click("Stickers");
    await until(() =>
      tests.querySelector(`[aria-label="Use ${sticker.filename}"]`),
    );
    tests.querySelector(`[aria-label="Use ${sticker.filename}"]`).click();
    await until(() => uploads.attachment && !tests.querySelector("dialog"));
    check(
      uploads.attachment.media.media_id === id && allocations === 0,
      "selection reuses stored bytes and ID",
    );
    click("Open media library");
    await until(() => tests.querySelector(".library-picker"));
    const reopened = tests.querySelector(".library-picker");
    check(
      document.activeElement === reopened,
      "reopening with queued media focuses the popup rather than a remove control",
    );
    await sleep(150);
    check(
      [...reopened.querySelectorAll(".library-sticker-actions")].every(
        (actions) => getComputedStyle(actions).opacity === "0",
      ),
      "reopening does not reveal unhovered sticker actions",
    );
    reopened.querySelector(".library-edit").click();
    await sleep(10);
    const remove = reopened.querySelector('[aria-label="Remove wave.gif"]');
    remove.focus();
    await sleep(150);
    check(
      getComputedStyle(remove.closest(".library-sticker-actions")).opacity ===
        "1",
      "keyboard focus still reveals the sticker actions",
    );
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => !tests.querySelector(".library-picker"));
    tests.querySelector('[aria-label="Remove attachment"]').click();
    await until(() => !uploads.attachment);
    check(
      abandonments === 0,
      "removing an existing asset from the composer does not abandon storage",
    );
  });

  await test("media library message save uses source access and retirement replaces downloaded media", async () => {
    let info = {
      ...sticker,
      path: new URL(`api/media/${id}/file`, serverBaseUrl()).pathname,
      library: true,
      saved: false,
      unavailable: false,
      expired: false,
      expires: null,
    };
    const calls = [];
    let finishSave;
    const saveGate = new Promise((resolve) => {
      finishSave = resolve;
    });
    api.mediaStatus = async () => info;
    api.libraryChange = async (...args) => {
      calls.push(args);
      await saveGate;
      info = { ...info, saved: true, expires: null };
      return { ok: true };
    };
    function draw(stickerMarkdown) {
      render(
        h(
          LibrarySourceContext.Provider,
          { value: "source-room" },
          h(ConsoleMessage, {
            message: {
              id: "sticker-message",
              sequence: 1,
              time: 1,
              from: "alice",
              markdown: true,
              text: `Caption\n\n${stickerMarkdown}`,
              mentions: [],
              reactions: {},
            },
            self: "alice",
            date: messageDate(1),
            grouped: true,
            canReply: true,
            onReply() {},
            onExpandedChange() {},
          }),
        ),
        tests,
      );
    }
    const mobile = matchMedia(
      "(max-width: 700px), (hover: none) and (pointer: coarse)",
    ).matches;
    const menu = () =>
      document.querySelector(
        '.message-action-items[aria-label="Message actions"]',
      );
    const saveButton = () => tests.querySelector(".library-save button");
    const pointer = (target, type, clientY = 100) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerType: "touch",
          pointerId: 1,
          clientX: 40,
          clientY,
        }),
      );
    async function hold(target) {
      pointer(target, "pointerdown");
      await until(menu);
      pointer(target, "pointerup");
    }
    async function dismiss() {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await until(() => !menu());
    }
    const originalFetch = window.fetch;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    const bytes = Uint8Array.from(
      atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
      (char) => char.charCodeAt(0),
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    window.fetch = (address, options) => {
      if (String(address).endsWith("/api/media/resolve"))
        return Promise.resolve(
          mediaResolution(address, options, {
            content_type: "image/gif",
            size: bytes.length,
          }),
        );
      if (String(address).includes(info.path))
        return Promise.resolve(
          new Response(bytes, {
            headers: { "Content-Type": "image/gif" },
          }),
        );
      return originalFetch(address, options);
    };
    httpImageCache.invalidate();
    try {
      draw(`![Wave](${info.path})`);
      await until(
        () =>
          saveButton() &&
          tests.querySelector(".sticker-hold-surface img")?.naturalWidth,
      );
      check(
        saveButton().title.includes("without acquiring ownership"),
        "an already-owned sticker is saved as a borrow without another charge",
      );
      if (mobile) {
        const caption = tests.querySelector(".message-markdown p");
        await hold(caption);
        check(
          !menu().querySelector('[aria-label^="Add to collection"]'),
          "holding the caption only offers message actions",
        );
        await dismiss();
        const surface = tests.querySelector(".sticker-hold-surface");
        const image = surface.querySelector("img");
        pointer(image, "pointerdown");
        await until(() => Number(getComputedStyle(image).scale) > 1);
        check(
          surface.hasAttribute("data-touch-held") &&
            getComputedStyle(surface).outlineStyle === "none" &&
            Number(getComputedStyle(image).scale) > 1,
          "pressing slightly enlarges the sticker without a focus border",
        );
        pointer(surface, "pointermove", 140);
        pointer(surface, "pointerup", 140);
        await sleep(520);
        check(
          !menu() && !surface.hasAttribute("data-touch-held"),
          "scrolling past a sticker clears its press state and does not open a menu",
        );
        await hold(image);
        check(
          !surface.hasAttribute("data-touch-held") &&
            document.querySelectorAll(".message-action-menu").length === 1 &&
            menu().querySelector('[aria-label^="Reply to"]'),
          "the sticker shares the message menu and release clears its press feedback",
        );
        const panel = menu().closest(".message-action-menu");
        const bounds = panel.getBoundingClientRect();
        const stickerBounds = surface.getBoundingClientRect();
        check(
          getComputedStyle(panel).visibility === "visible" &&
            (bounds.top >= stickerBounds.bottom ||
              bounds.bottom <= stickerBounds.top),
          "the shown popover sits beside the sticker when the viewport has room",
        );
        const add = menu().querySelector('[aria-label^="Add to collection"]');
        check(
          add?.getBoundingClientRect().height >= 44,
          "the sticker hold includes a fingertip-sized collection action",
        );
        check(
          !add.querySelector("small"),
          "borrowing shows no ownership charge",
        );
        info = { ...info, expires: Math.floor(Date.now() / 1000) + 7 * 86400 };
        window.dispatchEvent(
          new CustomEvent("commonroom-library-change", { detail: [id] }),
        );
        await until(() => saveButton().title.includes("800 bytes") && !menu());
        add.click();
        check(
          calls.length === 0,
          "the stale collection action cannot acquire ownership",
        );
        await hold(image);
        const refreshed = menu().querySelector(
          '[aria-label^="Add to collection"]',
        );
        check(
          refreshed?.querySelector("small")?.textContent.includes("800 bytes"),
          "reopening the sticker menu discloses the new storage charge",
        );
        refreshed.click();
      } else saveButton().click();
      await until(() => saveButton()?.textContent.trim() === "Saving…");
      const pendingHeight = saveButton().getBoundingClientRect().height;
      check(
        saveButton().disabled && pendingHeight >= (mobile ? 44 : 24),
        "the save control stays visible and disabled while the request is pending",
      );
      finishSave();
      await until(() => tests.textContent.includes("Saved"));
      check(
        saveButton().disabled &&
          saveButton().getBoundingClientRect().height === pendingHeight,
        "the Saved confirmation keeps the same visible button height",
      );
      check(
        calls[0][0] === id &&
          calls[0][1] === "save" &&
          calls[0][2] === "source-room",
        "saving identifies the authorized source",
      );
      render(null, tests);
      draw(`[Download sticker](${info.path})`);
      await until(() => tests.textContent.includes("Saved"));
      check(
        tests.querySelector(".library-save button")?.disabled &&
          calls.length === 1,
        "remounting reads saved state from the server and does not offer duplicate collection addition",
      );
      const expires = Math.floor(Date.now() / 1000) + 7 * 86400;
      info = { ...info, saved: false, expires };
      window.dispatchEvent(new Event("commonroom-library-change"));
      await until(
        () =>
          tests.querySelector(".library-save button")?.textContent ===
          "Add to collection",
      );
      if (mobile) {
        const link = tests.querySelector(".sticker-hold-surface a");
        await hold(link);
        const add = menu().querySelector('[aria-label^="Add to collection"]');
        check(
          add?.querySelector("small")?.textContent.includes("800 bytes"),
          "holding a linked sticker discloses the ownership charge in the message menu",
        );
        const releaseClick = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        });
        link.dispatchEvent(releaseClick);
        check(
          releaseClick.defaultPrevented && menu(),
          "releasing a linked sticker hold keeps the menu open",
        );
        await dismiss();
        let tapped = false;
        link.addEventListener(
          "click",
          (event) => {
            tapped = true;
            event.preventDefault();
          },
          { once: true },
        );
        pointer(link, "pointerdown");
        pointer(link, "pointerup");
        link.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            detail: 1,
          }),
        );
        check(
          tapped && !menu(),
          "an ordinary tap still activates the linked sticker",
        );
      }
      info = {
        ...info,
        saved: true,
        expires,
      };
      window.dispatchEvent(new Event("commonroom-library-change"));
      await until(
        () =>
          tests.querySelector(".library-save button")?.textContent ===
          "Keep in collection",
      );
      check(
        !tests.querySelector(".library-save button").disabled &&
          tests.querySelector(".library-save button").title.includes("800"),
        "a saved dangling sticker offers ownership acquisition with its storage charge",
      );
      saveButton().click();
      await until(
        () =>
          tests.querySelector(".library-save button")?.textContent === "Saved",
      );
      check(
        calls.length === 2 &&
          tests.querySelector(".library-save button").disabled,
        "keeping a dangling sticker uses the atomic save action and restores Saved state",
      );
      info = { ...info, unavailable: true };
      window.dispatchEvent(new Event("commonroom-library-change"));
      await until(() => tests.textContent.includes("Media unavailable"));
      check(
        !tests.querySelector(".sticker-hold-surface,.library-save"),
        "retirement removes already mounted media and save actions",
      );
      check(
        tests.textContent.includes(sticker.filename),
        "unavailability preserves the filename",
      );
      await sleep(10);
    } finally {
      render(null, tests);
      window.fetch = originalFetch;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
      httpImageCache.invalidate();
    }
  });
}
