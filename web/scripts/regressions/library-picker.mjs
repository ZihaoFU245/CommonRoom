import { h, render, options } from "preact";
import { useRef } from "preact/hooks";
import { Settings } from "../../src/components/Settings.tsx";
import { LibraryPicker } from "../../src/components/LibraryPicker.tsx";
import { ManagedAttachment } from "../../src/components/ManagedAttachment.tsx";
import { LibrarySourceContext } from "../../src/components/LibrarySourceContext.ts";
import { CollapsibleMessage } from "../../src/components/CollapsibleMessage.tsx";
import { ContentMotionContext } from "../../src/hooks/useContentResizeMotion.ts";
import { useVirtualTimeline } from "../../src/hooks/useVirtualTimeline.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { api, ApiError } from "../../src/api/client.ts";
import { serverBaseUrl } from "../../src/api/server.ts";
import { test, tests, until, check, sleep, empty } from "./harness.mjs";
import {
  id,
  sticker,
  page,
  PickerComposer,
  click,
  manage,
} from "./library-fixtures.mjs";

export async function libraryPickerRegressions() {
  await test("media library repeated icon clicks reverse picker motion immediately", async () => {
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.library = async () => page([]);
    render(h(PickerComposer), tests);
    click("Open media library");
    await until(() => tests.querySelector(".library-picker"));
    const picker = tests.querySelector(".library-picker");
    let animation = picker.getAnimations()[0];
    check(animation, "opening has an animation");
    await until(
      () =>
        picker.getAnimations().length === 0 &&
        getComputedStyle(picker).transform === "none",
      () => "the settled picker should release its opening transform",
    );
    for (let turn = 0; turn < 6; turn++) {
      click("Open media library");
      await until(() => picker.getAnimations()[0] !== animation);
      animation = picker.getAnimations()[0];
      check(animation, "each click immediately starts the requested direction");
      check(
        animation.playbackRate > 0 &&
          animation.effect.getTiming().easing === "ease-out",
        "closing and reopening both start promptly with ease-out",
      );
      check(
        animation.effect.getTiming().duration <= 120,
        "interrupted motion never restarts a full long transition",
      );
      animation.pause();
      animation.currentTime = Number(animation.effect.getTiming().duration) / 2;
      const painted = getComputedStyle(picker).opacity;
      const bounds = picker.getBoundingClientRect();
      click("Open media library");
      await until(() => picker.getAnimations()[0] !== animation);
      const reopened = picker.getAnimations()[0];
      reopened.pause();
      reopened.currentTime = 0;
      check(
        tests.querySelector(".library-picker") === picker,
        "reopening retains the mounted picker",
      );
      check(
        tests
          .querySelector('[aria-label="Open media library"]')
          .getAttribute("aria-expanded") === "true",
        "the latest click reopens instead of waiting for dismissal",
      );
      check(
        Math.abs(Number(getComputedStyle(picker).opacity) - Number(painted)) <
          0.02,
        "direction changes continue from the painted opacity without a jump",
      );
      const continued = picker.getBoundingClientRect();
      check(
        Math.abs(continued.width - bounds.width) < 1 &&
          Math.abs(continued.top - bounds.top) < 1,
        "reversal also preserves painted scale and placement",
      );
      reopened.play();
      await until(() => !picker.getAnimations().length);
      animation = reopened;
    }
    click("Open media library");
    await until(() => !tests.querySelector(".library-picker"));
    click("Open media library");
    await until(() => tests.querySelector(".library-picker"));
    const editor = tests.querySelector(".composer textarea");
    check(document.activeElement !== editor, "the open picker owns focus");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await until(() => !tests.querySelector(".library-picker"));
    check(
      document.activeElement !== editor,
      "history dismissal leaves the composer unfocused",
    );
    const matchMedia = window.matchMedia;
    window.matchMedia = (query) => {
      const result = matchMedia.call(window, query);
      if (query === "(prefers-reduced-motion: reduce)")
        Object.defineProperty(result, "matches", { value: true });
      return result;
    };
    try {
      click("Open media library");
      await until(() => tests.querySelector(".library-picker"));
      check(
        tests.querySelector(".library-picker").getAnimations().length === 0,
        "reduced motion reveals immediately without an animation",
      );
      click("Open media library");
      await until(() => !tests.querySelector(".library-picker"));
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  await test("media library has minimal sticker sections with independent pagination and Account quota", async () => {
    const later = {
      ...sticker,
      media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106179",
      filename: "hidden-cat.gif",
    };
    const calls = [];
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view, after) => {
      calls.push({ view, after });
      return after
        ? page([later])
        : {
            ...page([sticker]),
            next_cursor: view === "recent" ? null : "next",
          };
    };
    render(
      h(LibraryPicker, { canSelect: true, select() {}, close() {} }),
      tests,
    );
    click("Stickers");
    await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
    check(
      !tests.querySelector(".library-quota"),
      "recent stickers have no quota display",
    );
    await until(() => tests.querySelector(".library-preview"));
    check(
      !tests.querySelector(".library-quota"),
      "saved sticker browsing has no quota display",
    );
    check(
      [...tests.querySelectorAll(".library-content section h3")]
        .map((title) => title.textContent)
        .join(",") === "Recent,Collections",
      "sticker sections use small headings in order",
    );
    check(
      !tests.querySelector(
        ".library-topbar, .library-search, [role=searchbox]",
      ),
      "picker has no toolbar or search widgets",
    );
    const recentPreview = tests.querySelector(
      '[aria-label="Recent"] .library-sticker-tile',
    );
    const addPreview = tests.querySelector(".library-upload-tile");
    let collections = tests.querySelector('[aria-label="Collections"]');
    [...collections.querySelectorAll("button")]
      .find((button) => button.textContent === "Next page")
      .click();
    await until(() =>
      tests.querySelector(
        '[aria-label="Collections"] [aria-label="Use hidden-cat.gif"]',
      ),
    );
    collections = tests.querySelector('[aria-label="Collections"]');
    check(
      tests.querySelector('[aria-label="Recent"] .library-sticker-tile') ===
        recentPreview &&
        tests.querySelector(".library-upload-tile") === addPreview,
      "pagination preserves Recent and Add rather than rebuilding the preview",
    );
    check(
      calls.some((call) => call.view === "library" && call.after === "next"),
      "collections can reach later pages",
    );
    check(
      tests.querySelector('[aria-label="Recent"] [aria-label="Use wave.gif"]'),
      "paginating collections preserves recent stickers",
    );
    check(
      !tests.querySelector(
        '.library-management, .library-quota, [aria-label="Manage stickers"]',
      ),
      "picker contains no management or quota controls",
    );
    check(
      tests
        .querySelector('[aria-label="Collections"] .library-grid')
        .lastElementChild.classList.contains("library-upload-tile"),
      "the add-sticker square stays after the final sticker",
    );
    check(
      !calls.some((call) => call.view === "owned"),
      "the picker does not fetch a duplicate owned section",
    );
    const acquiredGrid = collections.querySelector(".library-grid");
    const uploadTile = acquiredGrid.querySelector(".library-upload-tile");
    const existingTile = acquiredGrid.querySelector(".library-sticker-tile");
    await until(
      () => {
        const uploadBounds = uploadTile.getBoundingClientRect();
        const existingBounds = existingTile.getBoundingClientRect();
        return (
          Math.abs(uploadBounds.top - existingBounds.top) < 1 &&
          uploadBounds.left > existingBounds.left &&
          Math.abs(uploadBounds.width - uploadBounds.height) < 1
        );
      },
      () => "the upload placeholder should settle beside the media as a square",
    );

    render(
      h(Settings, {
        state: empty,
        screen: "account",
        pending: false,
        onAccountCommand: async () => ({ kind: "notice", id: 1, text: "ok" }),
        onClose() {},
      }),
      tests,
    );
    await until(() =>
      tests.querySelector(
        '.settings-content[aria-label="Account"] .library-quota',
      ),
    );
    check(
      tests
        .querySelector(".library-quota")
        .title.includes("800 / 10,000 bytes"),
      "management exposes account media quota",
    );
  });

  await test("media library edit mode gates pointer and keyboard controls", async () => {
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async () => page([sticker]);
    render(
      h(LibraryPicker, {
        account: "edit-mode",
        canSelect: true,
        select() {},
        close() {},
      }),
      tests,
    );
    await manage();
    await until(() => tests.querySelector(".library-sticker-actions"));
    const edit = tests.querySelector(".library-edit");
    const actions = tests.querySelector(".library-sticker-actions");
    const remove = actions.querySelector("button");
    check(
      edit.textContent === "Edit" &&
        edit.getAttribute("aria-pressed") === "false",
      "Edit begins off beside Collections",
    );
    check(
      getComputedStyle(edit).borderRadius === "8px",
      "Edit uses rounded-square corners",
    );
    remove.focus();
    check(
      document.activeElement !== remove && actions.inert,
      "browsing skips manipulation controls in keyboard order",
    );
    edit.click();
    await until(() => !actions.inert);
    remove.focus();
    await until(
      () =>
        document.activeElement === remove &&
        getComputedStyle(actions).opacity === "1",
      () =>
        JSON.stringify({
          focus: document.activeElement?.outerHTML,
          opacity: getComputedStyle(actions).opacity,
          inert: actions.inert,
        }),
    );
    edit.click();
    await until(() => actions.inert);
    await until(() => getComputedStyle(actions).opacity === "0");
    check(
      getComputedStyle(actions).opacity === "0" && edit.textContent === "Edit",
      "Done restores clean sticker browsing",
    );
  });

  await test("media library drag reorders rows and columns smoothly and persists one move on drop", async () => {
    const initial = Array.from({ length: 6 }, (_, index) => ({
      ...sticker,
      media_id: `b5cd8a44-d8b7-4c63-91fe-3cc63f10617${index}`,
      filename: `drag-${index}.png`,
    }));
    let serverItems = initial.slice();
    let finish;
    const moves = [];
    let closed = false;
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) => page(view === "recent" ? [] : serverItems);
    api.libraryMove = (id, anchor) => {
      moves.push({ id, anchor });
      return new Promise((resolve) => {
        finish = () => {
          const item = serverItems.find((item) => item.media_id === id);
          serverItems = serverItems.filter((item) => item.media_id !== id);
          const index = anchor.before_id
            ? serverItems.findIndex(
                (item) => item.media_id === anchor.before_id,
              )
            : serverItems.findIndex(
                (item) => item.media_id === anchor.after_id,
              ) + 1;
          serverItems.splice(index, 0, item);
          resolve({ ok: true });
        };
      });
    };
    render(
      h(LibraryPicker, {
        account: "drag-layout",
        canSelect: true,
        select() {},
        close() {
          closed = true;
        },
      }),
      tests,
    );
    await manage();
    await until(
      () => tests.querySelectorAll(".library-sticker-tile").length === 6,
    );
    const picker = tests.querySelector(".library-picker");
    picker.style.width = "340px";
    picker.style.height = "700px";
    picker.style.top = "20px";
    tests.querySelector(".library-edit").click();
    await until(
      () => tests.querySelectorAll("[data-library-reorder-id]").length === 6,
    );
    const grid = tests.querySelector(".library-grid");
    const tiles = () => [...grid.querySelectorAll("[data-library-reorder-id]")];
    const ids = () => tiles().map((tile) => tile.dataset.libraryReorderId);
    const ratios = [1.8, 0.65, 1.2, 0.8, 1.4, 1];
    tiles().forEach((tile, index) =>
      tile.style.setProperty("--media-ratio", ratios[index]),
    );
    await sleep(350);
    const source = tiles()[0];
    const sibling = tiles()[1];
    const content = tests.querySelector(".library-content");
    const scrollBefore = content.scrollTop;
    const before = sibling.getBoundingClientRect();
    function pointer(type, target, x, y) {
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 24,
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    }
    const start = source.getBoundingClientRect();
    pointer(
      "pointerdown",
      source.querySelector(".library-preview"),
      start.left + 20,
      start.top + 20,
    );
    check(
      !document.querySelector(".library-drag-preview"),
      "clicks do not start a drag before the movement threshold",
    );
    const target = tiles()[4].getBoundingClientRect();
    const dragX = target.left + target.width / 2 - start.width / 2 + 20;
    const dragY = target.top + target.height / 2 - start.height / 2 + 20;
    let firstReorderedBox;
    const observeReorder = new MutationObserver(() => {
      if (ids()[4] !== initial[0].media_id) return;
      observeReorder.disconnect();
      const box = sibling.getBoundingClientRect();
      firstReorderedBox = {
        deltaX: box.left - before.left,
        deltaY: box.top - before.top + content.scrollTop - scrollBefore,
        animations: sibling.getAnimations().length,
      };
    });
    observeReorder.observe(grid, { childList: true });
    try {
      pointer("pointermove", document, dragX, dragY);
      await until(() => firstReorderedBox);
    } finally {
      observeReorder.disconnect();
    }
    check(
      firstReorderedBox.animations > 0 &&
        Math.abs(firstReorderedBox.deltaX) < 1 &&
        Math.abs(firstReorderedBox.deltaY) < 1,
      `reordering starts from the previous painted box before the next frame: ${JSON.stringify(firstReorderedBox)}`,
    );
    check(
      moves.length === 0,
      "pointer movement changes only the local preview",
    );
    const lifted = document.querySelector(".library-drag-preview");
    check(
      lifted.parentElement === document.body && lifted.matches(":popover-open"),
      "the lifted sticker escapes the picker's transformed containing block and clipping",
    );
    const held = lifted.getBoundingClientRect();
    const liftScale = held.width / start.width;
    check(
      Math.abs(held.left + 20 * liftScale - dragX) < 1 &&
        Math.abs(held.top + 20 * liftScale - dragY) < 1,
      "the same point on the lifted sticker stays attached to the pointer",
    );
    check(
      getComputedStyle(source).opacity === "0",
      "the original slot does not show a duplicate sticker",
    );
    await until(() => sibling.getAnimations().length);
    let motion = sibling.getAnimations()[0];
    motion.pause();
    motion.currentTime = 0;
    let box = sibling.getBoundingClientRect();
    check(
      motion.effect.getTiming().duration === 180 &&
        Math.abs(box.left - before.left) < 1 &&
        Math.abs(box.top - before.top + content.scrollTop - scrollBefore) < 1,
      `row and column movement starts at the previous painted box and lasts 180ms: ${JSON.stringify({ before, box, duration: motion.effect.getTiming().duration, scrollBefore, scrollAfter: content.scrollTop })}`,
    );
    motion.currentTime = 55;
    const interrupted = sibling.getBoundingClientRect();
    picker.style.width = "430px";
    await until(() => sibling.getAnimations()[0] !== motion);
    motion = sibling.getAnimations()[0];
    motion.pause();
    motion.currentTime = 0;
    box = sibling.getBoundingClientRect();
    check(
      Math.abs(box.width - interrupted.width) < 1 &&
        Math.abs(box.left - interrupted.left) < 1 &&
        Math.abs(box.top - interrupted.top) < 1,
      "resizing during a drag retargets width and both axes without snapping",
    );
    motion.play();
    pointer("pointerup", document, dragX, dragY);
    await until(
      () =>
        moves.length === 1 &&
        document.querySelector(".library-drag-preview")?.getAnimations().length,
    );
    check(
      moves[0].id === initial[0].media_id &&
        moves[0].anchor.before_id === initial[5].media_id,
      "one drop saves a neighboring ID rather than replacing a paginated collection",
    );
    finish();
    await until(
      () =>
        !document.querySelector(".library-drag-preview") &&
        !tests.querySelector(".library-edit").disabled,
    );
    check(
      !picker.querySelector("[data-library-drag-source]"),
      "drop animation releases its hidden source",
    );
    check(
      ids().join() === serverItems.map((item) => item.media_id).join(),
      "canonical server refresh preserves the optimistic order",
    );
    const saved = ids().join();
    const last = tiles().at(-1),
      first = tiles()[0];
    const lastBox = last.getBoundingClientRect(),
      firstBox = first.getBoundingClientRect();
    pointer(
      "pointerdown",
      last.querySelector(".library-preview"),
      lastBox.left + 10,
      lastBox.top + 10,
    );
    pointer(
      "pointermove",
      document,
      firstBox.left + firstBox.width / 2 - lastBox.width / 2 + 10,
      firstBox.top + firstBox.height / 2 - lastBox.height / 2 + 10,
    );
    await until(() => ids()[0] === last.dataset.libraryReorderId);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(
      () =>
        ids().join() === saved &&
        !document.querySelector(".library-drag-preview"),
    );
    await sleep(150);
    check(
      moves.length === 1 && picker.isConnected && !closed,
      "Escape animates back without saving or dismissing the picker",
    );
    const persistMove = api.libraryMove;
    api.libraryMove = async () => {
      await sleep(60);
      throw new ApiError(503, "Ordering unavailable");
    };
    const current = tiles()[0];
    const keyboardPreview = current.querySelector(".library-preview");
    keyboardPreview.focus();
    keyboardPreview.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => tests.textContent.includes("Ordering unavailable"));
    await until(() => ids().join() === saved);
    check(
      !tests.querySelector(".library-edit").disabled,
      "failed moves restore the server order and allow retry",
    );
    await until(() => document.activeElement === keyboardPreview);
    api.libraryMove = persistMove;
    document.activeElement.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await until(() => moves.length === 2);
    finish();
    await until(
      () =>
        !tests.querySelector(".library-edit").disabled &&
        document.activeElement === keyboardPreview,
    );
    check(
      ids().join() === serverItems.map((item) => item.media_id).join(),
      "successful and failed keyboard moves retain focus for the next arrow key",
    );
  });

  for (const position of ["edge", "center"]) {
    await test(`media library drag targets the tile ${position} without shifting back`, async () => {
      const items = Array.from({ length: 3 }, (_, index) => ({
        ...sticker,
        media_id: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      }));
      const moves = [];
      api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
      api.library = async (view) => page(view === "recent" ? [] : items);
      api.libraryMove = async (id, anchor) => {
        moves.push({ id, anchor });
        return { ok: true };
      };
      render(
        h(LibraryPicker, {
          account: `drag-target-${position}`,
          canSelect: true,
          select() {},
          close() {},
        }),
        tests,
      );
      await manage();
      const picker = tests.querySelector(".library-picker");
      picker.style.width = "340px";
      tests.querySelector(".library-edit").click();
      const grid = picker.querySelector(".library-grid");
      const tiles = () => [
        ...grid.querySelectorAll("[data-library-reorder-id]"),
      ];
      await until(() => tiles().length === 3);
      const [source, target, next] = tiles();
      tiles().forEach((tile, index) => {
        tile.style.flex = `0 0 ${index === 1 ? 140 : 32}px`;
        tile.style.height = "64px";
      });
      await sleep(350);
      function pointer(type, element, x, y) {
        element.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            button: 0,
            isPrimary: true,
            pointerId: 32,
            clientX: x,
            clientY: y,
          }),
        );
      }
      const sourceBox = source.getBoundingClientRect();
      const targetBox = target.getBoundingClientRect();
      const x =
        targetBox.left + (position === "edge" ? 10 : targetBox.width / 2);
      const y = targetBox.top + targetBox.height / 2;
      pointer(
        "pointerdown",
        source.querySelector(".library-preview"),
        sourceBox.left + sourceBox.width / 2,
        sourceBox.top + sourceBox.height / 2,
      );
      pointer("pointermove", document, x, y);
      await until(
        () => tiles()[1] === source,
        () => `the tile ${position} accepts the drag`,
      );
      const holdsOrder = () => tiles()[0] === target && tiles()[1] === source;
      let shiftedBack = false;
      const observer = new MutationObserver(() => {
        shiftedBack ||= !holdsOrder();
      });
      observer.observe(grid, { childList: true });
      try {
        for (const offset of [0, -1, 1, 14, 0]) {
          pointer("pointermove", document, x + offset, y);
          await sleep(120);
        }
      } finally {
        observer.disconnect();
      }
      check(
        !shiftedBack && holdsOrder(),
        "holding near the same point keeps the accepted slot",
      );
      if (position === "center") {
        pointer("pointermove", document, x - 14, y);
        await until(() => tiles()[0] === source);
        pointer("pointermove", document, x, y);
        await until(holdsOrder);
      }
      pointer("pointerup", document, x, y);
      await until(() => moves.length === 1);
      check(
        moves[0].id === source.dataset.libraryReorderId &&
          moves[0].anchor.before_id === next.dataset.libraryReorderId,
        "release saves the slot shown during the drag",
      );
    });
  }

  await test("media library drag scrolls overflow and releases cancelled or unmounted previews", async () => {
    const items = Array.from({ length: 20 }, (_, index) => ({
      ...sticker,
      media_id: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      filename: `scroll-${index}.gif`,
    }));
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) => page(view === "recent" ? [] : items);
    let saves = 0;
    api.libraryMove = async () => {
      saves++;
      return { ok: true };
    };
    render(
      h(LibraryPicker, {
        account: "scroll-drag",
        canSelect: true,
        select() {},
        close() {},
      }),
      tests,
    );
    await manage();
    const picker = tests.querySelector(".library-picker");
    picker.style.width = "300px";
    picker.style.maxHeight = "350px";
    tests.querySelector(".library-edit").click();
    await until(
      () => tests.querySelectorAll("[data-library-reorder-id]").length === 20,
    );
    await sleep(200);
    const root = tests.querySelector(".library-content");
    const tile = root.querySelector("[data-library-reorder-id]");
    const bounds = tile.getBoundingClientRect();
    const viewport = root.getBoundingClientRect();
    const pointer = (type, target, x, y) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 31,
          isPrimary: true,
          button: 0,
          clientX: x,
          clientY: y,
        }),
      );
    pointer(
      "pointerdown",
      tile.querySelector(".library-preview"),
      bounds.left + 20,
      bounds.top + 20,
    );
    pointer("pointermove", document, bounds.left + 20, viewport.bottom - 2);
    await until(() => document.querySelector(".library-drag-preview"));
    await sleep(450);
    check(
      root.scrollTop === 0,
      "dragging along the last visible row never triggers edge scrolling",
    );
    pointer("pointermove", document, bounds.left + 20, viewport.bottom + 26);
    await sleep(150);
    check(
      root.scrollTop === 0,
      "crossing the panel edge briefly does not scroll",
    );
    await until(
      () =>
        root.scrollTop > 30 && document.querySelector(".library-drag-preview"),
    );
    pointer("pointercancel", document, 0, 0);
    await until(
      () =>
        !document.querySelector(".library-drag-preview") &&
        !picker.querySelector("[data-library-drag-source]"),
    );
    check(
      saves === 0,
      "scrolling a cancelled drag never persists an intermediate order",
    );
    root.scrollTop = 0;
    await sleep(200);
    const first = root
      .querySelector("[data-library-reorder-id]")
      .querySelector(".library-preview");
    const start = first.getBoundingClientRect();
    pointer("pointerdown", first, start.left + 15, start.top + 15);
    pointer("pointermove", document, start.left + 30, start.top + 30);
    await until(() => document.querySelector(".library-drag-preview"));
    render(null, tests);
    pointer("pointerup", document, 0, 0);
    check(
      saves === 0 && !document.querySelector(".library-drag-preview"),
      "unmount cancels listeners and removes the floating preview",
    );
  });

  await test("media library Recent stays selectable and never draggable while Collections is edited", async () => {
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async () => page([sticker]);
    let selected = 0,
      reordered = 0;
    api.libraryMove = async () => {
      reordered++;
      return { ok: true };
    };
    render(
      h(LibraryPicker, {
        account: "recent-browsing",
        canSelect: true,
        select() {
          selected++;
        },
        close() {},
      }),
      tests,
    );
    await manage();
    tests.querySelector(".library-edit").click();
    await until(() =>
      tests.querySelector(
        '[aria-label="Collections"] [data-library-reorder-id]',
      ),
    );
    const recent = tests.querySelector('[aria-label="Recent"]');
    const preview = recent.querySelector(".library-preview");
    check(
      !recent.querySelector(
        "[data-library-reorder-id], .library-sticker-actions",
      ),
      "Recent exposes neither sorting nor edit actions",
    );
    const bounds = preview.getBoundingClientRect();
    preview.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        pointerId: 19,
        isPrimary: true,
        button: 0,
        clientX: bounds.left + 5,
        clientY: bounds.top + 5,
      }),
    );
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        pointerId: 19,
        isPrimary: true,
        button: 0,
        clientX: bounds.left + 35,
        clientY: bounds.top + 35,
      }),
    );
    check(
      !document.querySelector(".library-drag-preview"),
      "moving a Recent sticker does not start a reorder",
    );
    check(
      !preview.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true }),
      ),
      "Recent also suppresses the browser's native image drag",
    );
    preview.click();
    await until(() => selected === 1);
    check(
      reordered === 0,
      "Recent still selects a sticker normally while Edit is active",
    );
  });

  await test("media library motion coordinates removal wrapping reordering and interrupted resize", async () => {
    const initial = Array.from({ length: 4 }, (_, index) => ({
      ...sticker,
      media_id: `b5cd8a44-d8b7-4c63-91fe-3cc63f10617${index}`,
      filename: `motion-${index}.png`,
      available: true,
      owned: false,
    }));
    let items = initial;
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) => page(view === "recent" ? [] : items);
    render(
      h(LibraryPicker, {
        account: "layout-motion",
        canSelect: true,
        select() {},
        close() {},
      }),
      tests,
    );
    await manage();
    await until(
      () =>
        tests.querySelectorAll(".library-grid > .library-sticker-tile")
          .length === 4,
    );
    const picker = tests.querySelector(".library-picker");
    picker.style.width = "300px";
    await sleep(300);
    const root = tests.querySelector(".library-content");
    const grid = tests.querySelector(".library-grid");
    const add = grid.querySelector(".library-upload-tile");
    const start = add.getBoundingClientRect();
    items = initial.slice(0, 3);
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(
      () =>
        grid.querySelectorAll(".library-sticker-tile").length === 3 &&
        add.getAnimations().length,
    );
    let motion = add.getAnimations()[0];
    check(
      motion.effect.getTiming().duration === 180,
      "deletion retains its 180ms row movement",
    );
    motion.pause();
    motion.currentTime = 0;
    let rect = add.getBoundingClientRect();
    check(
      Math.abs(rect.top - start.top) < 1 &&
        Math.abs(rect.left - start.left) < 1,
      "row removal starts Add at its previous painted position",
    );
    check(
      root.querySelector(".library-motion-exit") &&
        !grid.querySelector(".library-motion-exit"),
      "removed preview fades outside flex layout",
    );
    motion.currentTime = 75;
    const interrupted = add.getBoundingClientRect();
    items = [initial[2], initial[0], initial[1], initial[3]];
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(
      () =>
        grid.querySelectorAll(".library-sticker-tile").length === 4 &&
        add.getAnimations()[0] !== motion,
    );
    motion = add.getAnimations()[0];
    check(
      motion.effect.getTiming().duration === 120,
      "additions and reordering use the faster 120ms timing",
    );
    motion.pause();
    motion.currentTime = 0;
    rect = add.getBoundingClientRect();
    check(
      Math.abs(rect.top - interrupted.top) < 1 &&
        Math.abs(rect.left - interrupted.left) < 1,
      "new additions retarget an interrupted row movement without a jump",
    );
    const first = grid.firstElementChild;
    check(
      first.querySelector("button").getAttribute("aria-label") ===
        "Use motion-2.png",
      "reordering preserves API order",
    );
    const previousResizeMotion = first.getAnimations()[0];
    if (previousResizeMotion) {
      previousResizeMotion.pause();
      previousResizeMotion.currentTime = 60;
    }
    const beforeResize = first.getBoundingClientRect();
    picker.style.width = "420px";
    await until(
      () =>
        first.getAnimations().length &&
        first.getAnimations()[0] !== previousResizeMotion,
    );
    const resizeMotion = first.getAnimations()[0];
    check(
      resizeMotion.effect.getTiming().duration === 120,
      "row resizing uses 120ms timing",
    );
    resizeMotion.pause();
    resizeMotion.currentTime = 0;
    const resized = first.getBoundingClientRect();
    check(
      Math.abs(resized.width - beforeResize.width) < 1 &&
        Math.abs(resized.top - beforeResize.top) < 1,
      "row resize preserves the current painted size before interpolation",
    );
    resizeMotion.currentTime = 60;
    const paintBeforeNotification = first.getBoundingClientRect();
    first.append(document.createComment("unrelated content notification"));
    await sleep(30);
    check(
      first.getAnimations()[0] === resizeMotion &&
        resizeMotion.currentTime === 60,
      "unchanged observer notifications retain the animation and its progress",
    );
    const paintAfterNotification = first.getBoundingClientRect();
    check(
      Math.abs(paintAfterNotification.left - paintBeforeNotification.left) <
        0.5 &&
        Math.abs(paintAfterNotification.width - paintBeforeNotification.width) <
          0.5,
      "unchanged notifications preserve the painted position and size",
    );
    for (const animation of root.getAnimations({ subtree: true }))
      animation.finish();
    items = [];
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(() => grid.children.length === 1);
    check(
      grid.firstElementChild === add &&
        root === tests.querySelector(".library-content"),
      "removing the final image preserves Add and the preview container",
    );
    await sleep(250);
    check(
      !root.querySelector(".library-motion-exit") &&
        !add.getAnimations().length,
      `exit layers and animations clean up after the final row settles: ${JSON.stringify({ ghosts: root.querySelectorAll(".library-motion-exit").length, animations: add.getAnimations().map((a) => ({ state: a.playState, time: a.currentTime, keys: a.effect.getKeyframes() })) })}`,
    );
  });

  await test("media library reduced motion cancels row transitions and releases observers", async () => {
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
    let items = [sticker];
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) => page(view === "recent" ? [] : items);
    try {
      render(
        h(LibraryPicker, {
          account: "motion-preference",
          canSelect: true,
          select() {},
          close() {},
        }),
        tests,
      );
      await manage();
      await until(() => tests.querySelector(".library-sticker-tile"));
      await sleep(250);
      const root = tests.querySelector(".library-content");
      items = [];
      window.dispatchEvent(new Event("commonroom-library-change"));
      await until(() => root.querySelector(".library-motion-exit"));
      reduced = true;
      for (const listener of listeners) listener();
      check(
        !root.querySelector(".library-motion-exit") &&
          root.getAnimations({ subtree: true }).length === 0,
        "changing reduced motion cancels movement and removes exit copies immediately",
      );
      items = [sticker];
      window.dispatchEvent(new Event("commonroom-library-change"));
      await until(() =>
        root.querySelector(".library-grid > .library-sticker-tile"),
      );
      check(
        root.getAnimations({ subtree: true }).length === 0,
        "reduced motion additions do not animate",
      );
      render(null, tests);
      check(
        listeners.size === 0,
        "unmount releases motion preference listeners",
      );
    } finally {
      window.matchMedia = original;
    }
  });

  await test("media library panel changes fade and outgoing controls become inert", async () => {
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async () => page([{ ...sticker, owner_count: 1 }]);
    render(
      h(LibraryPicker, {
        account: "panel-motion",
        canSelect: true,
        select() {},
        close() {},
      }),
      tests,
    );
    await manage();
    await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
    await sleep(250);
    const outgoing = tests.querySelector(".library-content");
    click("Emojis");
    await until(() => outgoing.inert && outgoing.getAnimations().length);
    check(outgoing.isConnected, "outgoing mode stays mounted for its fade");
    await until(() => !outgoing.isConnected);
    click("Stickers");
    await until(() =>
      tests.querySelector(
        '.library-content:not([inert]) [aria-label="Remove wave.gif"]',
      ),
    );
    tests.querySelector(".library-edit").click();
    await sleep(20);
    click("Remove wave.gif");
    await until(() => tests.querySelector(".library-confirmation-layer"));
    const layer = tests.querySelector(".library-confirmation-layer");
    await until(() => layer.getAnimations().length);
    await sleep(160);
    tests.querySelector(".library-confirmation-keep").click();
    await until(() => layer.inert && layer.getAnimations().length);
    check(
      layer.isConnected,
      "confirmation exits with an inert fade rather than disappearing",
    );
    await until(() => !layer.isConnected);
  });

  for (const disappeared of [false, true])
    await test(`media library confirmation restores focus when trigger ${disappeared ? "disappears" : "remains"}`, async () => {
      let items = [{ ...sticker, owner_count: 1 }];
      api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
      api.library = async () => page(items);
      render(
        h(LibraryPicker, {
          account: `return-focus-${disappeared}`,
          canSelect: true,
          select() {},
          close() {},
        }),
        tests,
      );
      await manage();
      await until(() => tests.querySelector(".library-edit"));
      tests.querySelector(".library-edit").click();
      await until(() => !tests.querySelector(".library-sticker-actions").inert);
      const trigger = tests.querySelector('[aria-label="Remove wave.gif"]');
      trigger.focus();
      trigger.click();
      await until(() => tests.querySelector(".library-confirmation-keep"));
      if (disappeared) {
        items = [];
        window.dispatchEvent(new Event("commonroom-library-change"));
        await until(() => !trigger.isConnected);
      }
      const keep = tests.querySelector(".library-confirmation-keep");
      keep.focus();
      keep.click();
      await until(() => !tests.querySelector(".library-confirmation"));
      check(
        document.activeElement ===
          (disappeared ? tests.querySelector(".library-edit") : trigger),
        "Keep sticker returns keyboard focus to the trigger or Edit fallback",
      );
    });

  await test("media library packs borderless previews by natural image proportions", async () => {
    const service = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const load = httpImageCache.load;
    const shapes = [
      [180, 100],
      [180, 100],
      [60, 100],
      [75, 100],
      [100, 100],
      [180, 100],
      [60, 100],
    ];
    const items = shapes.map((_, index) => ({
      ...sticker,
      media_id: `a5cd8a44-d8b7-4c63-91fe-3cc63f10617${index}`,
      filename: `layout-${index}.png`,
    }));
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    httpImageCache.load = async (href) => {
      const index = items.findIndex((item) => href.includes(item.media_id));
      const [width, height] = shapes[index];
      return URL.createObjectURL(
        new Blob(
          [
            `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal" /></svg>`,
          ],
          { type: "image/svg+xml" },
        ),
      );
    };
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async (view) => page(view === "recent" ? [] : items);
    try {
      render(
        h(LibraryPicker, {
          account: "natural-layout",
          canSelect: true,
          select() {},
          close() {},
        }),
        tests,
      );
      await manage();
      const picker = tests.querySelector(".library-picker");
      await until(
        () =>
          picker.querySelectorAll(".library-preview img").length ===
            shapes.length &&
          [...picker.querySelectorAll(".library-preview img")].every(
            (image) => image.complete && image.naturalWidth,
          ),
      );
      for (const width of [420, 300]) {
        picker.style.width = `${width}px`;
        await sleep(350);
        const previews = [...picker.querySelectorAll(".library-preview")];
        const grid = picker
          .querySelector(".library-grid")
          .getBoundingClientRect();
        previews.forEach((preview, index) => {
          const bounds = preview.getBoundingClientRect();
          const style = getComputedStyle(preview);
          check(
            Math.abs(
              bounds.width / bounds.height -
                shapes[index][0] / shapes[index][1],
            ) < 0.02,
            "preview keeps its natural aspect ratio without square padding",
          );
          check(
            style.borderTopWidth === "0px" && style.padding === "0px",
            "previews have no surrounding border or padding",
          );
          check(
            bounds.left >= grid.left - 1 && bounds.right <= grid.right + 1,
            "media stays inside the responsive row",
          );
        });
        check(
          previews[0].getBoundingClientRect().width >
            previews[2].getBoundingClientRect().width,
          "landscape previews receive more horizontal space than portraits",
        );
        check(
          previews
            .map((preview) => preview.getAttribute("aria-label"))
            .join(",") ===
            items.map((item) => `Use ${item.filename}`).join(","),
          "packing preserves collection and keyboard order",
        );
      }
    } finally {
      render(null, tests);
      httpImageCache.load = load;
      if (service) Object.defineProperty(navigator, "serviceWorker", service);
      else delete navigator.serviceWorker;
    }
  });

  await test("media library minimal emoji sections recents and animated composer insertion", async () => {
    const key = `commonroom-emoji:${serverBaseUrl()}:picker-test`;
    const saved = localStorage.getItem(key);
    localStorage.removeItem(key);
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.library = async () => page([sticker]);
    try {
      render(h(PickerComposer), tests);
      const input = tests.querySelector("textarea");
      input.focus();
      input.setSelectionRange(6, 11);
      const composerTop = tests
        .querySelector(".composer")
        .getBoundingClientRect().top;
      click("Open media library");
      for (let frame = 0; frame < 4; frame++) {
        await new Promise(requestAnimationFrame);
        check(
          Math.abs(
            tests.querySelector(".composer").getBoundingClientRect().top -
              composerTop,
          ) < 1,
          "first picker loading and reveal never shift the composer",
        );
      }
      await until(() =>
        tests.querySelector('[aria-label="Smileys & people"].emoji-grid'),
      );
      check(
        !tests.querySelector(".library-topbar, .library-search"),
        "emoji picker has no toolbar or search",
      );
      check(
        !tests.querySelector('[aria-label="Show more emoji"]'),
        "emoji browsing has no extra More control",
      );
      const emojiStyle = getComputedStyle(
        tests.querySelector(".emoji-grid button"),
      );
      check(
        emojiStyle.fontFamily.split(",")[0].trim().replaceAll('"', "") ===
          "Noto Color Emoji Web",
        "emoji tiles prefer the original Noto face",
      );
      check(
        !tests.textContent.includes("Media storage:"),
        "emoji browsing has no quota",
      );
      check(
        tests.querySelectorAll(".library-modes button").length === 2,
        "the picker only offers emoji and stickers",
      );
      check(
        tests.querySelector('[aria-label="Smileys & people"].emoji-grid'),
        "common smileys appear below Recent on first open",
      );
      check(
        [...tests.querySelectorAll(".library-modes button")].every(
          (button) =>
            !button.textContent.trim() && button.getAttribute("aria-label"),
        ),
        "mode buttons are icon-only with accessible labels",
      );
      check(
        tests.querySelector(".library-modes").getBoundingClientRect().width <
          100,
        "mode switch is compact",
      );
      const reveal = tests.querySelector("dialog").getAnimations()[0];
      check(
        reveal?.effect
          .getKeyframes()
          .some((frame) => frame.transform === "scale(0.15)"),
        "picker pops from its anchor like the user card",
      );
      await until(() => tests.querySelector('[aria-label="grinning face"]'));
      const previousVNode = options.vnode;
      let unchangedTileRenders = 0;
      options.vnode = (node) => {
        previousVNode?.(node);
        if (
          node.type === "button" &&
          node.props["aria-label"] === "grinning face with big eyes"
        )
          unchangedTileRenders++;
      };
      try {
        click("grinning face");
        await until(
          () => input.value === "hello 😀" && input.selectionStart === 8,
        );
        check(
          unchangedTileRenders === 0,
          "updating recents does not rebuild unrelated emoji tiles",
        );
      } finally {
        options.vnode = previousVNode;
      }
      check(
        tests.querySelector("dialog"),
        "inserting emoji keeps the picker open for another choice",
      );
      click("grinning face with big eyes");
      await until(() => input.value === "hello 😀😃");
      await until(
        () =>
          tests.querySelectorAll('[aria-label="Recent emoji"] button')
            .length === 2,
      );
      check(
        tests.querySelector('[aria-label="Recent emoji"] button')
          .textContent === "😃",
        "recents are ordered by the last selection",
      );
      click("Open media library");
      check(
        tests.querySelector("dialog"),
        "the popup remains mounted during its close animation",
      );
      await until(() => !tests.querySelector("dialog"));
      click("Open media library");
      await until(
        () =>
          tests.querySelectorAll('[aria-label="Recent emoji"] button')
            .length === 2,
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => !tests.querySelector("dialog"));
      click("Open media library");
      await until(() => tests.querySelector("dialog"));
      document.body.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true }),
      );
      await until(() => !tests.querySelector("dialog"));
    } finally {
      if (saved === null) localStorage.removeItem(key);
      else localStorage.setItem(key, saved);
    }
  });

  await test("media library remembers the tab and hides unavailable stickers", async () => {
    const account = "mode-test";
    const key = `commonroom-picker-mode:${serverBaseUrl()}:${account}`;
    const saved = localStorage.getItem(key);
    localStorage.removeItem(key);
    api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
    api.library = async () =>
      page([
        sticker,
        {
          ...sticker,
          media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106179",
          filename: "retired.gif",
          available: false,
        },
      ]);
    const mount = () =>
      render(
        h(LibraryPicker, { account, canSelect: true, select() {}, close() {} }),
        tests,
      );
    try {
      mount();
      click("Stickers");
      await until(() => tests.querySelector('[aria-label="Use wave.gif"]'));
      check(
        !tests.querySelector('[aria-label="Use retired.gif"]') &&
          !tests.querySelector('[aria-label="Acquire retired.gif"]') &&
          !tests.querySelector('[aria-label="Remove retired.gif"]') &&
          !tests.textContent.includes("Media unavailable"),
        "unavailable stickers are hidden rather than rendered as dead entries",
      );
      await until(() => localStorage.getItem(key) === "stickers");
      render(null, tests);
      mount();
      await until(() =>
        tests.querySelector('[aria-label="Stickers"][aria-pressed="true"]'),
      );
      const modes = tests.querySelector(".library-modes");
      const content = tests
        .querySelector(".library-content")
        .getBoundingClientRect();
      check(
        getComputedStyle(modes).position === "absolute" &&
          modes.getBoundingClientRect().top < content.bottom,
        "tab switch floats over the scrollable content",
      );
      click("Emojis");
      await until(() => localStorage.getItem(key) === "emoji");
      render(null, tests);
      mount();
      await until(() =>
        tests.querySelector('[aria-label="Emojis"][aria-pressed="true"]'),
      );
    } finally {
      if (saved === null) localStorage.removeItem(key);
      else localStorage.setItem(key, saved);
    }
  });

  await test("media library older-message scrolling preserves pending attachment rows and collection controls", async () => {
    let waiting = false;
    const pending = [];
    const entries = Array.from({ length: 100 }, (_, index) => ({
      key: `media-row-${index}`,
      kind: "message",
      message: { sequence: index + 1 },
    }));
    const mediaInfo = {
      ...sticker,
      path: `/api/media/${id}/file`,
      library: true,
      saved: false,
      unavailable: false,
      expired: false,
      expires: null,
    };
    api.mediaStatus = () =>
      waiting
        ? new Promise((resolve) => pending.push(resolve))
        : Promise.resolve(mediaInfo);
    let timeline;
    function History() {
      const viewport = useRef(null);
      const handle = useRef(null);
      const atBottom = useRef(false);
      timeline = handle;
      const window = useVirtualTimeline(entries, viewport, handle, atBottom);
      return h(
        "section",
        {
          ref: viewport,
          class: "message-list",
          style:
            "flex:none;height:240px;width:360px;overflow-y:auto;overflow-anchor:none",
        },
        h(
          "div",
          { class: "timeline-rows" },
          h("div", { style: { height: window.top, flexShrink: 0 } }),
          ...window.visible.map((entry) =>
            h(
              "div",
              { key: entry.key, "data-virtual-key": entry.key },
              h(
                LibrarySourceContext.Provider,
                { value: "scroll-source" },
                h(
                  CollapsibleMessage,
                  { expanded: true, onExpandedChange() {} },
                  h(
                    ManagedAttachment,
                    { id },
                    h(
                      "span",
                      {
                        "data-media-body": true,
                        style: "display:block;height:120px",
                      },
                      "Media preview",
                    ),
                  ),
                ),
              ),
            ),
          ),
          h("div", { style: { height: window.bottom, flexShrink: 0 } }),
        ),
      );
    }
    render(
      h(
        ContentMotionContext.Provider,
        { value: { current: false } },
        h(History),
      ),
      tests,
    );
    await until(() =>
      tests.querySelector(
        '[data-virtual-key="media-row-0"] .library-save button',
      ),
    );
    await sleep(300);
    const height = tests
      .querySelector('[data-virtual-key="media-row-0"]')
      .getBoundingClientRect().height;
    timeline.current.scrollToSequence(60);
    await until(() => !tests.querySelector('[data-virtual-key="media-row-0"]'));
    await sleep(300);
    waiting = true;
    const viewport = tests.querySelector(".message-list");
    viewport.scrollTop = 100;
    viewport.dispatchEvent(new Event("scroll"));
    await until(
      () =>
        tests.querySelector(
          '[data-virtual-key="media-row-0"] [data-layout-pending]',
        ) && pending.length,
    );
    const row = tests.querySelector('[data-virtual-key="media-row-0"]');
    check(
      row.querySelector("[data-media-body]"),
      "virtual remount retains content geometry while byte access remains independently authorized",
    );
    check(
      Math.abs(row.getBoundingClientRect().height - height) < 1,
      "shared virtual timeline preserves measured height while attachment access checks are pending",
    );
    const top = viewport.scrollTop;
    for (const resolve of pending.splice(0))
      resolve({ ...mediaInfo, saved: true });
    await until(
      () => row.querySelector(".library-save button")?.textContent === "Saved",
    );
    for (let frame = 0; frame < 20; frame++) {
      await new Promise(requestAnimationFrame);
      check(
        Math.abs(row.getBoundingClientRect().height - height) < 1,
        "restored message must not replay its loading reveal on any animation frame",
      );
    }
    check(
      Math.abs(row.getBoundingClientRect().height - height) < 1 &&
        Math.abs(viewport.scrollTop - top) < 1,
      "resolving Saved state keeps the older-message scroll anchor and row height stable",
    );
    const preview = row.querySelector("[data-media-body]");
    const image = document.createElement("img");
    let imageReady = false;
    Object.defineProperty(image, "complete", { get: () => imageReady });
    preview.append(image);
    preview.style.height = "0px";
    await sleep(30);
    check(
      Math.abs(row.getBoundingClientRect().height - height) < 1,
      "the same shared row reservation covers delayed image loading after metadata resolves",
    );
    preview.style.height = "120px";
    imageReady = true;
    image.dispatchEvent(new Event("load"));
    await until(() => row.style.minHeight === "");
    check(
      row.style.minHeight === "" && Math.abs(viewport.scrollTop - top) < 1,
      "image completion releases the shared reservation without moving the reader",
    );
    waiting = false;
    window.dispatchEvent(new Event("commonroom-library-change"));
    await until(
      () =>
        row.querySelector(".library-save button")?.textContent ===
        "Add to collection",
    );
    await sleep(300);
    check(
      Math.abs(row.getBoundingClientRect().height - height) < 1 &&
        Math.abs(viewport.scrollTop - top) < 1,
      "collection status refreshes reuse the same control without shifting older messages",
    );
  });
}
