import { h, render } from "preact";
import { prefersManualTextInput } from "../../src/features/preferences/inputFocus.ts";
import { useCommands } from "../../src/hooks/useCommands.ts";
import { ConsoleMessage } from "../../src/components/ConsoleMessage.tsx";
import { Composer } from "../../src/components/Composer.tsx";
import { useComposerResize } from "../../src/hooks/useComposerResize.ts";
import { useRef, useState } from "preact/hooks";
import { useCommandComposer } from "../../src/hooks/useCommandComposer.ts";
import { Chat } from "../../src/components/Chat.tsx";
import { messageDate } from "../../src/features/conversation/messages.ts";
import { api } from "../../src/api/client.ts";
import { defaultSeeds } from "../../src/features/preferences/palette.ts";
import {
  tests,
  sleep,
  check,
  until,
  probe,
  test,
  message,
  empty,
} from "./harness.mjs";

export async function composerRegressions() {
  await test("file drops follow composer attachment permissions", async () => {
    const uploads = [];
    const input = { current: null };
    function mount(draft) {
      render(
        h(
          "main",
          { class: "conversation" },
          h(Composer, {
            input,
            draft,
            canWrite: true,
            hints: [],
            activeHint: -1,
            minimumComposerHeight: 40,
            actualComposerHeight: 40,
            mediaUpload: {
              enabled: true,
              maxSize: 1024,
              start: async (file) => uploads.push(file.name),
            },
          }),
        ),
        tests,
      );
    }
    mount("");
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["hello"], "note.txt"));
    function drag(type, target = input.current) {
      return target.dispatchEvent(
        new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }),
      );
    }
    check(!drag("dragenter"), "file drag is handled");
    await sleep(20);
    const hint = tests.querySelector(".file-drop-hint");
    const icon = hint.querySelector("img");
    await icon.decode();
    check(
      icon.src.includes("file-plus-alt-svgrepo-com") &&
        tests.querySelector(".attach-button svg path")?.getAttribute("d") ===
          "M12 5v14M5 12h14" &&
        !hint.querySelector("button, [role=button]"),
      "only the drop hint uses the file-plus SVG and the picker keeps its plus",
    );
    const toggle = document.createElement("button");
    toggle.className = "navigation-toggle";
    tests.append(toggle);
    check(
      Number(getComputedStyle(hint).zIndex) >
        Number(getComputedStyle(toggle).zIndex),
      "the blur covers the navigation toggle",
    );
    toggle.remove();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    context.drawImage(icon, 0, 0, 24, 24);
    check(
      context.getImageData(0, 0, 1, 1).data[3] === 0 &&
        context.getImageData(5, 12, 1, 1).data[3] > 0 &&
        getComputedStyle(icon).backgroundColor === "rgba(0, 0, 0, 0)",
      "file outline renders on a transparent background",
    );
    input.current.dispatchEvent(
      new DragEvent("dragleave", {
        bubbles: true,
        relatedTarget: tests,
        dataTransfer,
      }),
    );
    await sleep(20);
    check(
      !tests.querySelector(".file-drop-hint"),
      "leaving chat clears the hint",
    );
    drag("dragenter");
    await sleep(20);
    check(
      tests.querySelector(".file-drop-hint"),
      "re-entering restores the hint",
    );
    drag("drop", tests.querySelector("main"));
    await sleep(20);
    check(
      !tests.querySelector(".file-drop-hint") && uploads.join() === "note.txt",
      "drop attaches once and clears hint",
    );
    drag("drop", tests);
    mount("/help");
    check(!drag("drop"), "blocked drop prevents browser navigation");
    mount("");
    dataTransfer.items.add(new File(["two"], "second.txt"));
    drag("drop");
    check(
      uploads.length === 1,
      "outside, command and multiple drops are ignored",
    );
    render(null, tests);
  });

  await test("composer drafts follow conversation identity and acknowledgements", async () => {
    const identity = "composer-draft-browser-fixture";
    const key = `commonroom-composer-drafts:${identity}`;
    const input = { current: null };
    let composer;
    function Probe({ selected, scope }) {
      composer = useCommandComposer({
        botCommands: [],
        identity,
        draftScope: scope,
        selected,
        direct: false,
        peer: null,
        state: empty,
        room: undefined,
        input,
        pending: false,
        aliases: {},
        serverCommands: [],
        availableCommands: [],
        send() {},
      });
      return h("textarea", { ref: input, value: composer.draft });
    }
    const choose = (selected, scope = selected) =>
      render(h(Probe, { selected, scope }), tests);
    const value = () => tests.querySelector("textarea").value;
    try {
      choose("alpha", "stable-alpha");
      composer.setDraft("alpha draft");
      await until(() => value() === "alpha draft");
      const acknowledge = composer.captureDraftClear("alpha draft");
      choose("beta");
      await until(() => value() === "");
      composer.setDraft("beta draft");
      await until(() => value() === "beta draft");
      acknowledge();
      check(
        value() === "beta draft",
        "an acknowledgement clears its own conversation",
      );
      choose("renamed-alpha", "stable-alpha");
      await until(() => value() === "");
      composer.setDraft("new draft");
      await until(() => value() === "new draft");
      const stale = composer.captureDraftClear("new draft");
      composer.setDraft("newer draft");
      stale();
      render(null, tests);
      choose("renamed-alpha", "stable-alpha");
      await until(() => value() === "newer draft");
      choose("beta");
      await until(() => value() === "beta draft");
    } finally {
      render(null, tests);
      localStorage.removeItem(key);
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
          permissions: [
            "w:message.create",
            "w:message.edit.own",
            "w:message.retract.own",
            "w:message.react",
          ],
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
        () =>
          p.current.draft === "new draft" && p.current.outgoing.length === 0,
      );
      p.current.edit("/markdown invalid");
      await until(() => p.current.draft === "/markdown invalid");
      p.current.send(new Event("submit"));
      await sleep(50);
      check(
        p.current.draft === "/markdown invalid",
        "invalid local preferences keep their draft for correction",
      );
      const original = message(1);
      const acknowledge = async (operation, count) => {
        await until(() => frames.length === count);
        const frame = frames.at(-1);
        check(
          frame.room === "team" &&
            !("text" in frame) &&
            JSON.stringify(frame.operation) === JSON.stringify(operation),
          `${operation.kind} sends its own typed operation without a slash command`,
        );
        p.current.receive({ kind: "notice", id: frame.id, text: "" });
      };
      p.current.setReplyTarget({ ...original, view: "team" });
      p.current.edit("reply body");
      await until(() => p.current.draft === "reply body");
      p.current.send(new Event("submit"));
      await acknowledge(
        { kind: "reply", id: original.id, text: "reply body" },
        3,
      );
      const edit = p.current.editMessage(original, "edited body");
      await acknowledge(
        { kind: "edit", id: original.id, text: "edited body" },
        4,
      );
      check(
        await edit,
        "the typed edit resolves only after its acknowledgement",
      );
      p.current.reactTo(original, "👍");
      await acknowledge({ kind: "react", id: original.id, reaction: "👍" }, 5);
      p.current.retract(original);
      await until(() => p.current.deleteConfirmation === "message");
      check(frames.length === 5, "delete waits for confirmation");
      p.current.confirmDelete();
      await acknowledge({ kind: "retract", id: original.id }, 6);
    } finally {
      p.close();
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

  await test("message reactions and timestamps show quick hover details", async () => {
    for (const grouped of [false, true]) {
      const date = messageDate(1);
      const showMessage = (reactions) =>
        render(
          h(ConsoleMessage, {
            message: { ...message(1), reactions },
            date,
            grouped,
            self: "alice",
            canReact: true,
            onExpandedChange() {},
          }),
          tests,
        );
      showMessage({ "👍": ["alice", "bob"] });
      const tooltip = () => document.querySelector(".message-hover-tooltip");
      for (const [target, detail] of [
        [tests.querySelector("time"), date.full],
        [tests.querySelector(".message-reactions button"), "alice, bob"],
      ]) {
        const pointer = (kind, pointerType) =>
          target.dispatchEvent(
            new PointerEvent(kind, { bubbles: true, pointerType }),
          );
        pointer("pointerover", "touch");
        await sleep(220);
        check(!tooltip(), "touch does not trigger a hover tooltip");
        pointer("pointerover", "mouse");
        await until(() => tooltip()?.textContent === detail);
        pointer("pointerout", "mouse");
        await until(() => !tooltip());
      }
      tests.querySelector(".message-reactions button").dispatchEvent(
        new PointerEvent("pointerover", {
          bubbles: true,
          pointerType: "mouse",
        }),
      );
      await until(tooltip);
      showMessage({});
      await until(() => !tooltip());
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
        canSelectReply: true,
        debug: true,
        onSelectText() {},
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
    check(
      !tests.querySelector(
        ".message-action-trigger, .message-actions [aria-controls^='details-']",
      ),
      "the message row has no action trigger or debug ellipsis",
    );
    const touch = matchMedia("(hover: none) and (pointer: coarse)").matches;
    let inlinePickerSize;
    if (!touch) {
      check(
        getComputedStyle(inline.parentElement).display !== "none",
        "desktop retains inline actions",
      );
      inline.click();
      check(action === "reply", "desktop Reply uses the existing action");
      tests.querySelector(".message-actions summary").click();
      await until(() => tests.querySelector(".message-actions details").open);
      inlinePickerSize = tests
        .querySelector(".reaction-picker")
        .getBoundingClientRect();
      tests
        .querySelector('.reaction-choices [aria-label="Add reaction 👍"]')
        .click();
      check(action === "👍", "desktop Add reaction stays available");
    } else {
      check(
        getComputedStyle(tests.querySelector(".message-actions")).display ===
          "none",
        "touch hides the inline action row",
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
          getComputedStyle(code).userSelect !== "text",
        "links retain native selection and code follows the message hold surface",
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
    check(
      !highlighted(),
      "touch-down does not highlight a row while scrolling",
    );
    pointer("pointermove", innerHeight - 50);
    check(!highlighted(), "scroll movement clears the pressed highlight");
    pointer("pointerup");
    await sleep(520);
    check(!menu(), "scroll movement cancels a hold");
    const context = (pointerType) =>
      new PointerEvent("contextmenu", {
        pointerType,
        bubbles: true,
        cancelable: true,
        clientX: 120,
        clientY: 100,
      });
    const mouseMenu = context("mouse");
    body.dispatchEvent(mouseMenu);
    await until(menu);
    check(
      mouseMenu.defaultPrevented && menu().getBoundingClientRect().left === 120,
      "mouse context menu opens at the pointer on touch and desktop layouts",
    );
    const addReaction = menu().querySelector(".message-action-items button");
    const option = addReaction.getBoundingClientRect();
    const clickX = Math.round(option.left + 35);
    const clickY = Math.round(option.top + option.height / 2);
    addReaction.dispatchEvent(
      new PointerEvent("click", {
        bubbles: true,
        pointerType: "mouse",
        detail: 1,
        clientX: clickX,
        clientY: clickY,
      }),
    );
    await until(() => menu()?.querySelector(".message-reaction-menu"));
    check(
      [
        ...menu().querySelectorAll(
          ".reaction-choices button:not(.reaction-more)",
        ),
      ]
        .map((button) => button.textContent)
        .join(",") === "😂,❤️,😭,🤣,👍",
      "the reaction picker shows the five preferred emoji in order",
    );
    const picker = menu().getBoundingClientRect();
    if (inlinePickerSize) {
      check(
        Math.abs(inlinePickerSize.width - picker.width) <= 1 &&
          Math.abs(inlinePickerSize.height - picker.height) <= 1,
        `both reaction pickers use the same dimensions (inline ${inlinePickerSize.width} × ${inlinePickerSize.height}, menu ${picker.width} × ${picker.height})`,
      );
    }
    const viewport = window.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportRight = viewportLeft + (viewport?.width ?? innerWidth);
    const viewportBottom = viewportTop + (viewport?.height ?? innerHeight);
    const expectedLeft = Math.min(clickX, viewportRight - picker.width - 8);
    const belowClick = clickY + 8;
    const aboveClick = clickY - picker.height - 8;
    const expectedTop =
      belowClick + picker.height <= viewportBottom - 8
        ? belowClick
        : Math.max(viewportTop + 8, aboveClick);
    check(
      Math.abs(picker.left - expectedLeft) <= 1 &&
        Math.abs(picker.top - expectedTop) <= 1,
      `the reaction picker opens beside the click with viewport clamping (expected ${expectedLeft}, ${expectedTop}, got ${picker.left}, ${picker.top})`,
    );
    menu().querySelector('[aria-label="Add reaction 👍"]').click();
    await until(() => !menu());
    body.dispatchEvent(context("mouse"));
    await until(menu);
    menu().querySelector('[aria-label="Show message details"]').click();
    await until(() => !menu() && row.querySelector(".message-debug"));
    body.dispatchEvent(context("mouse"));
    await until(menu);
    menu().querySelector('[aria-label="Hide message details"]').click();
    await until(() => !menu() && !row.querySelector(".message-debug"));
    const hold = async () => {
      pointer("pointerdown");
      const nativeMenu = context("touch");
      body.dispatchEvent(nativeMenu);
      check(
        nativeMenu.defaultPrevented && !menu(),
        "the touch context event leaves opening to the hold timer",
      );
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
      const normalLinkMenu = context("touch");
      body.append(link);
      link.dispatchEvent(normalLinkMenu);
      check(
        !normalLinkMenu.defaultPrevented,
        "ordinary links retain the browser context menu",
      );
      link.append(image);
      const imageMenu = context("touch");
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
        .join(",") ===
        "Add reaction,Copy message,Select text,Reply,Edit,Delete,Show details",
      "allowed commands are arranged in order",
    );
    const actionList = menu().querySelector(".message-action-items");
    actionList.querySelector("button").click();
    await until(() => menu()?.querySelector(".message-reaction-menu"));
    check(
      !actionList.isConnected,
      "the reaction picker replaces the menu focusgroup",
    );
    const bottomAnchor = menu().getBoundingClientRect().bottom;
    const more = menu().querySelector(".reaction-more");
    more.click();
    await until(() => menu()?.querySelector(".emoji-grid button"));
    const emojiScroll = menu().querySelector(".reaction-emoji-scroll");
    await until(
      () => Math.abs(menu().getBoundingClientRect().bottom - bottomAnchor) <= 1,
    );
    check(
      more.getAttribute("aria-expanded") === "true" &&
        emojiScroll.scrollHeight > emojiScroll.clientHeight &&
        getComputedStyle(emojiScroll).scrollbarWidth === "none" &&
        menu().getBoundingClientRect().top >= viewportTop + 7,
      "the scrollable emoji grid fits above a bottom-edge hold without moving its anchor",
    );
    emojiScroll.scrollTop = 90;
    await until(() => emojiScroll.scrollTop > 0);
    await sleep(20);
    check(
      menu()?.contains(emojiScroll),
      "scrolling emoji keeps the picker open",
    );
    more.click();
    await until(() => !emojiScroll.isConnected);
    check(
      more.getAttribute("aria-expanded") === "false",
      "the chevron also collapses the grid",
    );
    more.click();
    await until(() =>
      menu()?.querySelector('.emoji-grid [aria-label="grinning face"]'),
    );
    menu().querySelector('.emoji-grid [aria-label="grinning face"]').click();
    await until(() => !menu());
    check(action === "😀", "the expanded grid submits a reaction");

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

    for (const [origin, key, shiftKey] of [
      [row, "ContextMenu", false],
      [touch ? row : inline, "F10", true],
    ]) {
      origin.focus();
      origin.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => menu()?.contains(document.activeElement));
      window.dispatchEvent(new Event("scroll"));
      await sleep(20);
      check(
        menu()?.contains(document.activeElement),
        "a scroll update keeps the keyboard menu anchored to the row",
      );
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true }),
      );
      check(
        document.activeElement.textContent === "Show details",
        "keyboard reaches the last item",
      );
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
      await until(() => !menu());
      check(
        document.activeElement === row && action === "reply",
        "Escape returns focus to the message without invoking an action",
      );
    }
    const link = document.createElement("a");
    link.href = "#test-link";
    link.textContent = "Linked message";
    body.append(link);
    const linkMenu = context("mouse");
    link.dispatchEvent(linkMenu);
    check(
      !linkMenu.defaultPrevented && !menu(),
      "right-click leaves link actions to the browser",
    );
    render(
      h(ConsoleMessage, {
        message: message(2),
        self: "alice",
        date: messageDate(2),
        grouped: true,
        onSelectText() {},
        onExpandedChange() {},
      }),
      tests,
    );
    tests.querySelector(".message-body").dispatchEvent(context("mouse"));
    await until(menu);
    check(
      [...menu().querySelectorAll("button")]
        .map((button) => button.textContent)
        .join(",") === "Copy message,Select text",
      "a read-only message offers text actions without write actions",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
    await until(() => !menu());
  });

  await test("inline reaction emoji fit a short transcript", async () => {
    if (matchMedia("(hover: none) and (pointer: coarse)").matches) return;
    let reaction;
    render(
      h(
        "section",
        { class: "message-list", style: { height: "170px" } },
        h(ConsoleMessage, {
          message: message(1),
          self: "alice",
          date: messageDate(1),
          grouped: true,
          canReact: true,
          onReact: (_message, value) => {
            reaction = value;
          },
          onExpandedChange() {},
        }),
      ),
      tests,
    );
    const transcript = tests.querySelector(".message-list");
    const trigger = tests.querySelector(".message-actions summary");
    trigger.click();
    await until(() => trigger.parentElement.open);
    const panel = tests.querySelector(".reaction-picker");
    const more = panel.querySelector(".reaction-more");
    const content = panel.querySelector(".reaction-picker-content");
    const form = panel.querySelector("form");
    const formOffset = () =>
      form.getBoundingClientRect().top -
      panel.querySelector(".reaction-choices").getBoundingClientRect().bottom;
    const collapsedOffset = formOffset();
    const motionEnabled = !matchMedia("(prefers-reduced-motion: reduce)")
      .matches;
    const animatingHeight = () =>
      content
        .getAnimations()
        .some((animation) =>
          animation.effect
            .getKeyframes()
            .some((frame) => frame.height !== undefined),
        );
    await sleep(50);
    more.click();
    if (motionEnabled) await until(animatingHeight);
    await until(() => panel.querySelector(".emoji-grid"));
    await until(() => {
      const area = transcript.getBoundingClientRect();
      const bounds = panel.getBoundingClientRect();
      const scroll = panel.querySelector(".reaction-emoji-scroll");
      return (
        bounds.top >= area.top &&
        bounds.bottom <= area.bottom &&
        scroll.clientHeight >= 44 &&
        scroll.scrollHeight > scroll.clientHeight
      );
    });
    const grid = panel.querySelector(".emoji-grid");
    check(
      grid.getAttribute("aria-label") === "Smileys & people" &&
        !grid.querySelector('[aria-label="dog face"]'),
      "the constrained picker shows the requested emoji category",
    );
    await until(() => !animatingHeight());
    const scroll = panel.querySelector(".reaction-emoji-scroll");
    check(
      scroll.nextElementSibling === form &&
        form.getBoundingClientRect().top >=
          scroll.getBoundingClientRect().bottom &&
        formOffset() > collapsedOffset,
      "expanding the grid pushes the custom reaction form below it",
    );
    more.click();
    if (motionEnabled) await until(animatingHeight);
    await until(() => !grid.isConnected);
    more.click();
    await until(() => panel.querySelector(".emoji-grid"));
    await until(() => !animatingHeight());
    transcript.style.height = "130px";
    form.style.fontSize = "18px";
    await until(() => panel.clientHeight < 130);
    panel.scrollTop = panel.scrollHeight;
    check(
      form.getBoundingClientRect().bottom <=
        panel.getBoundingClientRect().bottom,
      "the custom form remains reachable when the picker itself must scroll",
    );
    const emoji = panel.querySelector(
      '.emoji-grid [aria-label="grinning face"]',
    );
    emoji.focus({ preventScroll: true });
    emoji.click();
    await until(() => !trigger.parentElement.open);
    check(
      reaction === "😀" && document.activeElement === trigger,
      "the inline expanded picker submits reactions and restores keyboard focus",
    );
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
    const bounds = row.getBoundingClientRect();
    const start = bounds.left;
    const x = (bounds.left + bounds.right) / 2;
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
    function touchMove(clientX, clientY) {
      const event = new Event("touchmove", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", {
        value: [{ clientX, clientY }],
      });
      return body.dispatchEvent(event);
    }
    try {
      for (const direction of [1, -1]) {
        pointer("pointerdown", x);
        pointer("pointermove", x + direction * 91);
        const outline = getComputedStyle(row, "::after").maskImage;
        const tint = getComputedStyle(row, "::before").backgroundColor;
        pointer("pointermove", x + direction * 92);
        check(
          row.hasAttribute("data-reply-ready") &&
            getComputedStyle(row, "::after").maskImage !== outline &&
            getComputedStyle(row, "::before").backgroundColor !== tint,
          "the reply badge and glyph fill at the trigger distance",
        );
        pointer("pointermove", x + direction * 91);
        check(
          !row.hasAttribute("data-reply-ready") &&
            getComputedStyle(row, "::after").maskImage === outline,
          "the reply icon returns to its outline below the trigger distance",
        );
        pointer("pointermove", x + direction * 104);
        const icon = getComputedStyle(row, "::after");
        check(
          Math.abs(row.getBoundingClientRect().left - start - direction * 104) <
            1 &&
            icon.opacity === "1" &&
            Number.parseFloat(icon.maskSize) === 32 &&
            Number.parseFloat(icon.scale) === -direction,
          "the row follows the touch and the reply icon points toward the message",
        );
        check(
          replies === pulses.length && replies === (direction === 1 ? 0 : 1),
          "dragging does not commit before release",
        );
        pointer("pointermove", x + direction * 104, 235);
        check(
          row.hasAttribute("data-reply-ready") &&
            !touchMove(x + direction * 104, 235),
          "a horizontal reply swipe stays locked through vertical drift",
        );
        pointer("pointerup", x + direction * 104, 235);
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
      pointer("pointermove", x + 3, 83);
      pointer("pointermove", x + 19, 94);
      pointer("pointermove", x + 36, 67);
      check(
        !row.hasAttribute("data-reply-swiping"),
        "small movement and ambiguous diagonals leave the row still",
      );
      pointer("pointermove", x + 91, 83);
      check(
        row.hasAttribute("data-reply-swiping") &&
          !row.hasAttribute("data-reply-ready"),
        "an upward start can still become a horizontal drag without triggering a reply below threshold",
      );
      pointer("pointerup", x + 91, 83);
      for (const [dx, dy] of [
        [15, -45],
        [25, 45],
      ]) {
        pointer("pointerdown", x);
        pointer("pointermove", x + dx, 100 + dy);
        pointer("pointermove", x + 104);
        check(
          touchMove(x + 104, 100) && !row.hasAttribute("data-reply-swiping"),
          "a vertical start never becomes a reply swipe",
        );
        pointer("pointerup", x + 104);
      }
      pointer("pointerdown", 5);
      pointer("pointermove", 110);
      pointer("pointerup", 110);
      const link = document.createElement("a");
      link.href = "#swipe-test";
      body.append(link);
      pointer("pointerdown", x, 100, link);
      pointer("pointermove", x + 104, 100, link);
      pointer("pointerup", x + 104, 100, link);
      pointer("pointerdown", x);
      pointer("pointermove", x + 104);
      pointer("pointercancel", x + 104);
      pointer("pointerup", x + 104);
      check(
        replies === 2 &&
          pulses.length === 2 &&
          !row.hasAttribute("data-reply-swiping") &&
          !row.hasAttribute("data-reply-ready") &&
          !document.querySelector(".message-action-menu"),
        "short drags, scrolls, edge swipes, links, and cancellations do not reply",
      );
      const image = document.createElement("img");
      image.className = "message-image";
      image.setAttribute("role", "button");
      image.setAttribute("aria-haspopup", "dialog");
      body.append(image);
      await until(
        () => Math.abs(row.getBoundingClientRect().left - start) < 0.5,
      );
      pointer("pointerdown", x, 100, image);
      pointer("pointermove", x + 104, 100, image);
      pointer("pointerup", x + 104, 100, image);
      const click = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      });
      check(
        replies === 3 && !image.dispatchEvent(click),
        "swiping a previewable image replies and suppresses its click",
      );
    } finally {
      if (original) Object.defineProperty(navigator, "vibrate", original);
      else delete navigator.vibrate;
    }
  });

  await test("fast and slow swipes on selective reply quotes reply to the containing message", async () => {
    const sent = {
      ...message(2),
      markdown: true,
      text: "> [bob](#message-m-1:1:0)\n>\n> Quoted words\n\nMy answer.",
    };
    const replies = [];
    const jumps = [];
    render(
      h(ConsoleMessage, {
        message: sent,
        self: "alice",
        date: messageDate(2),
        grouped: true,
        canReply: true,
        canSelectReply: true,
        onReply: ({ id }) => replies.push(id),
        onJumpToReply: (target) => jumps.push(target),
        onExpandedChange() {},
      }),
      tests,
    );
    const row = tests.querySelector(".chat-message");
    await until(() => row.querySelector(".reply-quote > span"));
    const quote = row.querySelector(".reply-quote > span");
    const x = window.innerWidth / 2;
    const y = quote.getBoundingClientRect().top + 8;
    const pointer = (type, dx = 0, dy = 0) =>
      quote.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "touch",
          clientX: x + dx,
          clientY: y + dy,
        }),
      );
    const clickQuote = () =>
      quote.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        }),
      );

    pointer("pointerdown");
    pointer("pointerup");
    check(
      clickQuote() &&
        jumps.length === 1 &&
        jumps[0].excerpt.text === "Quoted words",
      "a tap still jumps to the quoted excerpt",
    );

    pointer("pointerdown");
    pointer("pointerup", 104, 7);
    check(
      replies.length === 1 &&
        replies[0] === sent.id &&
        !clickQuote() &&
        jumps.length === 1,
      "a fast flick that crosses the threshold on release replies once and suppresses the quote jump",
    );

    pointer("pointerdown");
    pointer("pointermove", -45, 4);
    check(
      row.hasAttribute("data-reply-swiping") &&
        !row.hasAttribute("data-reply-ready"),
      "a slower swipe reveals the row action before the threshold",
    );
    pointer("pointermove", -104, 8);
    check(
      row.hasAttribute("data-reply-ready"),
      "the quote can arm the swipe-to-reply action",
    );
    pointer("pointerup", -104, 8);
    check(
      replies.length === 2 &&
        replies[1] === sent.id &&
        !clickQuote() &&
        jumps.length === 1,
      "a slower swipe replies to the containing message and skips the quote jump",
    );

    pointer("pointerdown");
    pointer("pointermove", 8, 41);
    pointer("pointerup", 104, 41);
    check(
      replies.length === 2 && !row.hasAttribute("data-reply-swiping"),
      "a scroll starting on the quote cannot later become a reply",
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
          team: {
            revision: 1,
            count: 0,
            first: null,
            oldest: 1,
            through: 1000,
          },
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
          frames[0].operation?.kind === "send" &&
            frames[0].operation.text === nextText,
          "submission sends after rejection",
        );
      } finally {
        render(null, tests);
        window.WebSocket = OriginalSocket;
        history.replaceState(null, "", savedHash || location.pathname);
      }
    });
  }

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
      const profile = preview.querySelector(".contact-info-trigger");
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
        return h(
          "div",
          { class: "composer" },
          h("textarea", {
            ref: input,
            value: draft,
            placeholder: "Message or command",
            style: {
              width: "90px",
              flex: "none",
              height: `${actualComposerHeight}px`,
            },
          }),
        );
      }
      try {
        render(h(Editor), tests);
        const element = tests.querySelector("textarea");
        await sleep(80);
        const minimum = element.getBoundingClientRect().height;
        check(
          minimum < 35 && getComputedStyle(element).textOverflow === "ellipsis",
          "the long placeholder stays on one line in a narrow empty composer",
        );
        edit("line\n".repeat(8));
        await until(
          () => element.getBoundingClientRect().height > minimum + 20,
        );
        edit("");
        await until(
          () => element.getBoundingClientRect().height <= minimum + 2,
        );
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

  await test("bot activity names the bot and keeps its draft out of the live region", async () => {
    const { BotProgress } =
      await import("../../src/components/BotProgress.tsx");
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
                draft: Array.from(
                  { length: 20 },
                  (_, i) => `Line ${i + 1}`,
                ).join("\n"),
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
}

export async function selectionReplyRegressions() {
  await test("message text navigation and desktop selective replies", async () => {
    const savedHash = location.hash;
    const narrow = matchMedia(
      "(max-width: 700px), (hover: none) and (pointer: coarse) and (max-height: 500px)",
    ).matches;
    history.replaceState(null, "", narrow ? "#room=team" : location.pathname);
    const OriginalSocket = window.WebSocket;
    const originals = [
      {
        ...message(1),
        from: "bob",
        text: "First part. Second part. Second part.",
      },
      {
        ...message(2),
        from: "carol",
        markdown: true,
        text:
          "**Third part** and more.\n\n" +
          "More lines.\n".repeat(32) +
          "\nHidden excerpt\n\n<span>literal</span> https://example.com",
      },
    ];
    const room = {
      name: "team",
      id: "team-id",
      owner: "alice",
      members: ["alice", "bob", "carol"],
      permissions: ["r:message.read", "w:message.create"],
      commands: [
        {
          name: "/user",
          usage: "/user passwd old-password new-password",
          description: "Change your password",
          requirements: "",
          section: "Account",
          admin: false,
          console: false,
        },
      ],
      messages: originals,
    };
    const unread = {
      count: 0,
      first: null,
      oldest: 1,
      through: 2,
      revision: 1,
    };
    const state = { ...empty, rooms: [room], unread: { team: unread } };
    const frames = [];
    let connection;
    const deliver = (data) =>
      connection.onmessage?.({ data: JSON.stringify(data) });
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = 1;
      constructor() {
        connection = this;
        queueMicrotask(() => {
          this.onopen?.();
          deliver(state);
        });
      }
      send(raw) {
        frames.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    };
    api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.read = async () => ({ ok: true });
    api.me = async () => state;
    api.history = async () => ({
      view: "team",
      messages: originals,
      revision: 1,
      has_before: false,
      has_after: false,
    });
    try {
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
      await until(() => tests.querySelector(".connection.online"));
      await until(() =>
        tests.querySelector("#message-m-2 .message-markdown strong"),
      );
      const timeline = tests.querySelector(".message-list");
      timeline.style.maxHeight = "170px";
      await until(() => timeline.scrollHeight - timeline.clientHeight >= 40);
      timeline.dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, deltaY: -20 }),
      );
      timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight - 20;
      await sleep(300);
      const position = timeline.scrollTop;
      check(position > 0, "the text page opens from a scrolled timeline");
      const sourceRow = tests.querySelector("#message-m-2");
      const touch = matchMedia("(pointer: coarse)").matches;
      async function openTextPage(viaTouch = false) {
        const renderedText = sourceRow.querySelector(
          ".message-markdown strong",
        );
        const pointer = (type) =>
          renderedText.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              pointerType: "touch",
              pointerId: 1,
              isPrimary: true,
              clientX: 120,
              clientY: 100,
            }),
          );
        if (viaTouch) {
          pointer("pointerdown");
        } else {
          sourceRow.focus({ preventScroll: true });
          sourceRow.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "F10",
              shiftKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
        await until(
          () => document.querySelector(".message-action-items"),
          () =>
            `row connected: ${sourceRow.isConnected}, row focused: ${sourceRow === document.activeElement}`,
        );
        if (viaTouch) pointer("pointerup");
        [...document.querySelectorAll(".message-action-items button")]
          .find((button) => button.textContent === "Select text")
          .click();
        await until(() => tests.querySelector(".message-text-page"));
        return tests.querySelector(".message-text-page");
      }
      const page = await openTextPage(touch);
      const pageStyle = getComputedStyle(page);
      check(
        pageStyle.overflowX === "hidden" &&
          pageStyle.overflowY === "auto" &&
          pageStyle.overscrollBehaviorX === "auto" &&
          pageStyle.overscrollBehaviorY === "contain",
        "the text page scrolls vertically and leaves horizontal gestures to browser history",
      );
      const raw = page.querySelector(".message-text-source");
      check(
        raw.textContent === originals[1].text &&
          !raw.firstElementChild &&
          getComputedStyle(raw).whiteSpace === "pre-wrap" &&
          getComputedStyle(raw).userSelect === "text" &&
          getComputedStyle(raw).fontSize ===
            getComputedStyle(sourceRow).fontSize,
        "message text is literal, wrapped, selectable, and uses the chat font size",
      );
      check(
        location.hash === "#room=team" &&
          !JSON.stringify(window.history.state).includes("Hidden excerpt") &&
          tests.querySelector(".chat-layout").inert &&
          document.activeElement === page.querySelector("button"),
        "the text page takes focus without exposing the source in browser history",
      );
      const range = document.createRange();
      range.setStart(raw.firstChild, 2);
      range.setEnd(raw.firstChild, 12);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      check(
        selection.toString() === "Third part",
        "the raw text supports partial selection",
      );
      selection.removeAllRanges();
      page.querySelector("button").click();
      await until(() => !page.isConnected);
      check(
        timeline.scrollTop === position && document.activeElement === sourceRow,
        "Back restores the same timeline position and focuses the message",
      );
      const reopened = await openTextPage();
      window.history.back();
      await until(() => !reopened.isConnected);
      check(
        timeline.scrollTop === position && document.activeElement === sourceRow,
        "browser Back also returns to the message",
      );
      window.history.forward();
      await until(() => tests.querySelector(".message-text-page"));
      check(
        tests.querySelector(".message-text-source").textContent ===
          originals[1].text,
        "browser Forward reopens the in-memory text page",
      );
      window.history.back();
      await until(() => !tests.querySelector(".message-text-page"));
      timeline.style.removeProperty("max-height");
      if (touch) return;
      await sleep(100);
      timeline.scrollTop = 0;
      await sleep(50);
      const button = () => tests.querySelector(".selection-reply-button");
      const answers = () => [
        ...tests.querySelectorAll(".selection-reply-answer"),
      ];
      const pressEnter = (field) =>
        field.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      function write(field, text) {
        field.value = text;
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const note = tests.querySelector(".composer textarea");
      const passwordCommand = "/user passwd fixture-old fixture-new";
      write(note, passwordCommand);
      const firstText = tests.querySelector(
        "#message-m-1 .message-body p",
      ).firstChild;
      const thirdText = tests.querySelector(
        "#message-m-2 .message-markdown strong",
      ).firstChild;
      const choose = async (node, start, end, answer) => {
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, end);
        const point = range.getBoundingClientRect();
        const pointer = {
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: point.right,
          clientY: point.bottom - 1,
        };
        node.parentElement.dispatchEvent(
          new PointerEvent("pointerdown", pointer),
        );
        document.getSelection().removeAllRanges();
        document.getSelection().addRange(range);
        await sleep(30);
        check(!button(), "the button stays hidden during a drag");
        node.parentElement.dispatchEvent(
          new PointerEvent("pointerup", pointer),
        );
        await until(
          () => button() && getComputedStyle(button()).visibility === "visible",
        );
        const bounds = button().getBoundingClientRect();
        check(
          bounds.left >= 0 &&
            bounds.right <= innerWidth &&
            bounds.top >= 0 &&
            bounds.bottom <= innerHeight,
          "Reply stays within the viewport, including the fixed-position fallback",
        );
        check(
          bounds.bottom < pointer.clientY || bounds.top > pointer.clientY,
          "Reply does not cover the pointer",
        );
        check(
          Math.abs(
            (bounds.left + bounds.right) / 2 - (point.left + point.right) / 2,
          ) <= 1,
          "Reply is centered over the selection",
        );
        timeline.focus({ preventScroll: true });
        timeline.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            bubbles: true,
            cancelable: true,
          }),
        );
        check(
          document.activeElement === button(),
          "Tab reaches the selection action",
        );
        button().click();
        await until(
          () => note.getAttribute("aria-label") === "Reply to selected text",
        );
        check(
          note.value === "" &&
            tests.querySelectorAll(".composer-area textarea").length === 1,
          "the normal input bar edits the new reply",
        );
        write(note, answer);
        await until(
          () => !tests.querySelector('[aria-label="Save reply"]').disabled,
        );
        pressEnter(note);
        await until(() => answers().at(-1)?.textContent === answer);
        check(frames.length === 0, "Enter stages the reply locally");
      };
      await choose(firstText, 0, 10, "First answer");
      await choose(firstText, 25, 36, "Second answer");
      const popover = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        "showPopover",
      );
      const pane = tests.querySelector(".conversation-pane");
      if (popover)
        Object.defineProperty(HTMLElement.prototype, "showPopover", {
          value: undefined,
        });
      pane.style.transform = "translateZ(0)";
      try {
        await choose(thirdText, 0, 10, "Third answer");
      } finally {
        if (popover)
          Object.defineProperty(HTMLElement.prototype, "showPopover", popover);
        pane.style.removeProperty("transform");
      }
      check(
        answers().length === 3 && note.value === passwordCommand,
        "selections across and within messages preserve the draft and earlier answers",
      );
      tests.querySelector('[aria-label="Edit reply 2 to bob"]').click();
      await until(() => note.value === "Second answer");
      write(note, "Discard this edit");
      await until(() => note.value === "Discard this edit");
      note.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => answers()[1]?.textContent === "Second answer");
      tests.querySelector('[aria-label="Edit reply 2 to bob"]').click();
      await until(() => note.value === "Second answer");
      write(note, "Revised second answer");
      await until(
        () => !tests.querySelector('[aria-label="Save reply"]').disabled,
      );
      tests.querySelector('[aria-label="Save reply"]').click();
      await until(() => answers()[1]?.textContent === "Revised second answer");
      check(
        !frames.length && note.value === passwordCommand,
        "editing preserves the note and stays local",
      );
      const submit = () => tests.querySelector(".send-button").click();
      check(
        tests.querySelector('[aria-label="Run command"]'),
        "the staged composer identifies the command",
      );
      submit();
      await until(() => frames.length === 1);
      const command = frames.shift();
      check(
        command.text === passwordCommand && !command.operation,
        "a credential draft goes through the command path even with replies staged",
      );
      deliver({ kind: "notice", id: command.id, text: "Password changed" });
      await until(() => note.value === "");
      check(
        answers().length === 3 && !tests.textContent.includes("fixture-new"),
        "running the command preserves replies and keeps credentials out of the transcript",
      );
      write(note, "Existing draft");
      await until(() => tests.querySelector('[aria-label="Send message"]'));

      submit();
      await until(() => frames.length === 1 && answers().length === 0);
      const frame = frames[0];
      check(
        frame.markdown && frame.operation.kind === "send",
        "the selections send as one ordinary message",
      );
      deliver({ kind: "error", id: frame.id, text: "Try again" });
      await until(() => tests.querySelector(".outgoing-message button"));
      tests.querySelector(".outgoing-message button").click();
      await until(
        () => answers().length === 3 && note.value === "Existing draft",
      );
      check(
        answers()
          .map((field) => field.textContent)
          .join(",") === "First answer,Revised second answer,Third answer",
        "failed sends restore all the individual answers",
      );
      submit();
      await until(() => frames.length === 2);
      check(
        frames[1].operation.text === frame.operation.text,
        "retry sends the same body",
      );
      deliver({ kind: "notice", id: frames[1].id, text: "sent" });
      deliver({
        kind: "conversation",
        view: "team",
        id: room.id,
        messages: [
          ...originals,
          { ...message(3), markdown: true, text: frame.operation.text },
          {
            ...message(4),
            markdown: true,
            text: "> [alice](#message-m-2:2)\n>\n> Hidden excerpt\n\nLegacy reply",
          },
        ],
        unread: { ...unread, through: 4, revision: 2 },
      });
      const sent = () => tests.querySelector("#message-m-3 .message-markdown");
      await until(
        () => sent()?.querySelectorAll("button.reply-quote").length === 3,
      );
      const quotes = [...sent().querySelectorAll("button.reply-quote")];
      check(
        quotes
          .map((quote) => quote.querySelector("strong").textContent)
          .join(",") === "bob,bob,carol",
        "sent excerpts show only the author in the regular reply header",
      );
      check(
        quotes.map((quote) => quote.lastElementChild.textContent).join(",") ===
          "First part,Second part,Third part",
        "sent excerpts use the regular quote buttons",
      );
      quotes[1].lastElementChild.click();
      const highlight = () =>
        CSS.highlights?.get("selection-reply-jump")?.values().next().value;
      await until(highlight);
      check(
        highlight().toString() === "Second part" &&
          highlight().startOffset === 25 &&
          location.hash === "#room=team",
        "clicking the quote highlights the exact occurrence in the source message",
      );
      const original = () => tests.querySelector("#message-m-2");
      check(
        original().querySelector(".message-preview.folded"),
        "the older quote points inside a folded message",
      );
      const legacyQuote = tests.querySelector(
        "#message-m-4 button.reply-quote",
      );
      const attribution = legacyQuote.querySelector("strong");
      check(
        attribution.textContent === "alice" &&
          attribution.querySelector("bdi").textContent === "alice" &&
          !attribution.hasAttribute("data-name-color"),
        "sender-authored Markdown shows the author as plain text in the reply header",
      );
      const history = tests.querySelector(".message-list");
      const start = history.scrollTop;
      const positions = [];
      const record = () => positions.push(history.scrollTop);
      history.addEventListener("scroll", record);
      try {
        legacyQuote.click();
        await until(() => highlight()?.toString() === "Hidden excerpt");
      } finally {
        history.removeEventListener("scroll", record);
      }
      const arrived = history.scrollTop;
      check(
        positions.some(
          (position) => position > start + 1 && position < arrived - 1,
        ),
        "the jump scrolls through intermediate positions before the highlight appears",
      );
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
      check(
        Math.abs(history.scrollTop - arrived) <= 1,
        "highlighting the excerpt does not cause a second scroll",
      );
      check(
        original().querySelector(".message-preview.expanded"),
        "older selective quotes reveal and highlight text inside a folded message",
      );
    } finally {
      render(null, tests);
      window.WebSocket = OriginalSocket;
      history.replaceState(null, "", savedHash || location.pathname);
    }
  });
}
