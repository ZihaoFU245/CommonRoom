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
    check(
      !highlighted(),
      "touch-down does not highlight a row while scrolling",
    );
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
      getComputedStyle(trigger).clipPath === "none" &&
        trigger.offsetWidth >= 44,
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
      const image = document.createElement("img");
      image.className = "message-image";
      image.setAttribute("role", "button");
      image.setAttribute("aria-haspopup", "dialog");
      body.append(image);
      pointer("pointerdown", x, 100, image);
      pointer("pointermove", x + 75, 100, image);
      pointer("pointerup", x + 75, 100, image);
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
