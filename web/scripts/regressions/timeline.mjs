import { h, render } from "preact";
import { useHistory } from "../../src/hooks/useHistory.ts";
import { useReadTracking } from "../../src/hooks/useReadTracking.ts";
import { useHistoryNoticeMotion } from "../../src/hooks/useHistoryNoticeMotion.ts";
import { useHistoryPaging } from "../../src/hooks/useHistoryPaging.ts";
import { MessageList } from "../../src/components/MessageList.tsx";
import { ConsoleMessage } from "../../src/components/ConsoleMessage.tsx";
import { useState } from "preact/hooks";
import { Chat } from "../../src/components/Chat.tsx";
import { messageDate } from "../../src/features/conversation/messages.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { serverBaseUrl } from "../../src/api/server.ts";
import { api } from "../../src/api/client.ts";
import { defaultSeeds } from "../../src/features/preferences/palette.ts";
import {
  tests,
  sleep,
  check,
  until,
  deferred,
  probe,
  test,
  message,
  empty,
} from "./harness.mjs";

export async function timelineRegressions() {
  await test("room switch preserves the pixel inside a delayed sticker", async () => {
    const url = location.href;
    const entryState = history.state;
    const originalSocket = window.WebSocket;
    const originalLoad = httpImageCache.load;
    const worker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const stickerId = "39f07922-6a1a-469c-95fb-42345c78f01b";
    const path = new URL(`api/media/${stickerId}/file`, serverBaseUrl())
      .pathname;
    const canvas = document.createElement("canvas");
    canvas.width = 120;
    canvas.height = 240;
    const bytes = await new Promise((resolve) => canvas.toBlob(resolve));
    const media = {
      media_id: stickerId,
      path,
      filename: "sticker.png",
      size: bytes.size,
      content_type: "image/png",
      library: true,
      expired: false,
      expires: null,
    };
    const gate = deferred();
    let delay = false;
    const rooms = ["a", "b"].map((name) => ({
      id: `${name}-sticker-restore`,
      name,
      owner: "alice",
      members: ["alice"],
      permissions: ["r:message.read"],
      commands: [],
      messages: Array.from({ length: 60 }, (_, index) => ({
        ...message(index + 1),
        id: `${name}-${index}`,
        text: `Message ${index + 1}`,
        ...(name === "a" && index === 5
          ? { text: `![sticker](${path})`, markdown: true }
          : {}),
      })),
    }));
    const state = {
      ...empty,
      rooms,
      unread: Object.fromEntries(
        rooms.map(({ name }) => [
          name,
          {
            revision: 1,
            oldest: 1,
            through: 60,
            count: 0,
            first: null,
          },
        ]),
      ),
    };
    const pick = (name) =>
      [...tests.querySelectorAll(".room-link")]
        .find(
          (button) =>
            button.querySelector(".chat-row-name")?.textContent === name,
        )
        .click();
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: undefined,
      });
      httpImageCache.load = async (_, signal) => {
        if (delay) await gate.promise;
        signal.throwIfAborted();
        return URL.createObjectURL(bytes);
      };
      api.cachedMediaStatus = () => media;
      api.mediaStatus = async () => media;
      api.me = async () => state;
      api.read = async () => ({ ok: true });
      api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
      api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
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
      history.replaceState(null, "", "#room=a");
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
      const viewport = tests.querySelector(".message-list");
      const anchor = () => viewport.querySelector('[data-virtual-key="a-5"]');
      const offset = () =>
        anchor()?.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top;
      const loaded = () =>
        anchor()?.querySelector("img.message-image")?.naturalWidth;
      const describe = () =>
        JSON.stringify({
          view: location.hash,
          top: viewport.scrollTop,
          offset: offset(),
          rows: [...viewport.querySelectorAll("[data-sequence]")].map(
            (row) => row.dataset.sequence,
          ),
          anchor: anchor()?.innerText,
          height: anchor()?.getBoundingClientRect().height,
          image: anchor()?.querySelector("img.message-image")?.outerHTML,
          complete: anchor()?.querySelector("img.message-image")?.complete,
        });
      await sleep(120);
      viewport.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -120, bubbles: true }),
      );
      viewport.scrollTop = 0;
      await until(loaded, describe);
      await sleep(250);
      const originalImage = anchor()
        .querySelector("img.message-image")
        .getBoundingClientRect();
      check(
        anchor().getBoundingClientRect().height > 150,
        "the viewport can start inside the sticker",
      );
      viewport.scrollTop += offset() + 120;
      await until(() => Math.abs(offset() + 120) <= 1);
      const saved = offset();
      pick("b");
      await until(() => viewport.querySelector('[data-virtual-key^="b-"]'));
      delay = true;
      pick("a");
      await until(
        () => anchor()?.querySelector(".message-image-loading"),
        describe,
      );
      const reserved = anchor()
        .querySelector(".message-image-loading")
        .getBoundingClientRect();
      check(
        Math.abs(reserved.width - originalImage.width) < 1 &&
          Math.abs(reserved.height - originalImage.height) < 1,
        "the loading sticker reserves its measured dimensions",
      );
      await sleep(350);
      check(
        Math.abs(offset() - saved) <= 1 &&
          anchor().getBoundingClientRect().bottom >
            viewport.getBoundingClientRect().top,
        `the pending sticker still contains the saved pixel: wanted ${saved}, got ${offset()}, ${describe()}`,
      );
      gate.resolve();
      await until(loaded, describe);
      await sleep(250);
      check(
        Math.abs(offset() - saved) <= 1,
        `room switch restores the same pixel inside the sticker: wanted ${saved}, got ${offset()}`,
      );
    } finally {
      gate.resolve();
      render(null, tests);
      httpImageCache.load = originalLoad;
      window.WebSocket = originalSocket;
      if (worker) Object.defineProperty(navigator, "serviceWorker", worker);
      else delete navigator.serviceWorker;
      history.replaceState(entryState, "", url);
    }
  });

  for (const { arrived, older } of [
    { arrived: false, older: false },
    { arrived: false, older: true },
    { arrived: true, older: false },
    { arrived: true, older: true },
  ]) {
    await test(`chat reload opens at ${arrived ? "the first unread message" : "the bottom"} ${older ? "after reading older history" : "from the bottom"}`, async () => {
      const url = location.href;
      const entryState = history.state;
      const positionKey = "commonroom-reading-position";
      const savedPosition = sessionStorage.getItem(positionKey);
      const entriesByType = performance.getEntriesByType;
      const OriginalSocket = window.WebSocket;
      const loaded = [];

      const messages = Array.from({ length: 160 }, (_, index) => ({
        ...message(index + 1),
        text: `Message ${index + 1}`,
        time: 1784000000 + index * 120,
      }));
      const state = (through) => ({
        ...empty,
        rooms: [
          {
            id: "reload-room",
            name: "reload",
            owner: "alice",
            members: ["alice"],
            permissions: ["r:message.read"],
            commands: [],
            messages: messages.slice(through - 20, through),
          },
        ],
        unread: {
          reload: {
            revision: through,
            oldest: 1,
            through,
            count: Math.max(0, through - 80),
            first: through > 80 ? 81 : null,
          },
        },
      });
      let snapshot = state(80);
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
      api.me = async () => snapshot;
      api.read = async () => ({ ok: true });
      api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
      api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
      api.history = async (view, _signal, range) => {
        loaded.push(range);
        const { through, revision } = snapshot.unread[view];
        const start =
          range.around === undefined
            ? through - 40
            : Math.max(0, range.around - 20);
        const batch = messages.slice(start, Math.min(through, start + 40));
        return {
          view,
          revision,
          messages: batch,
          has_before: start > 0,
          has_after: batch.at(-1).sequence < through,
        };
      };
      const mount = () =>
        render(
          h(Chat, {
            appUpdate: { available: false },
            initial: snapshot,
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
      const viewport = () => tests.querySelector(".message-list");
      const bottomGap = () =>
        viewport().scrollHeight -
        viewport().clientHeight -
        viewport().scrollTop;
      const row = (sequence) =>
        viewport()
          .querySelector(`[data-sequence="${sequence}"]`)
          ?.closest("[data-virtual-key]");
      const offset = (sequence) =>
        row(sequence).getBoundingClientRect().top -
        viewport().getBoundingClientRect().top;
      try {
        history.replaceState(null, "", "#room=reload");
        sessionStorage.removeItem(positionKey);
        mount();
        await until(() => row(80) && bottomGap() < 1);
        if (older) {
          viewport().dispatchEvent(
            new WheelEvent("wheel", { deltaY: -120, bubbles: true }),
          );
          viewport().scrollTop -= viewport().clientHeight * 1.5;
          viewport().dispatchEvent(new Event("scroll"));
        }
        await sleep(120);
        const visible = [
          ...viewport().querySelectorAll("[data-sequence]"),
        ].find(
          (element) =>
            element.getBoundingClientRect().bottom >
            viewport().getBoundingClientRect().top,
        );
        const sequence = Number(visible.dataset.sequence);
        if (older) {
          // A reload after upgrading may still see a saved anchor from an older client.
          sessionStorage.setItem(
            positionKey,
            JSON.stringify({
              owner: JSON.stringify([
                serverBaseUrl(),
                snapshot.account_access.id,
                snapshot.sync?.instance,
              ]),
              id: "reload-room",
              bottom: false,
              sequence,
              offset: offset(sequence),
              through: 80,
            }),
          );
        }
        render(null, tests);
        if (arrived) snapshot = state(160);
        const { first, through } = snapshot.unread.reload;
        const placed = () =>
          first === null
            ? row(through) && bottomGap() <= 1
            : row(first)?.querySelector(".unread-divider") &&
              offset(first) >= -2 &&
              offset(first) <= 24;
        loaded.length = 0;
        performance.getEntriesByType = (type) =>
          type === "navigation"
            ? [{ type: "reload" }]
            : entriesByType.call(performance, type);
        mount();
        await until(placed, () =>
          JSON.stringify({
            first,
            through,
            gap: bottomGap(),
            loaded,
            offset: first !== null && row(first) ? offset(first) : null,
          }),
        );
        await sleep(150);
        check(
          placed(),
          "the initial reading position stays stable after layout",
        );
        const around = loaded.flatMap(({ around }) =>
          around === undefined ? [] : [around],
        );
        check(
          first === null
            ? around.length === 0
            : around.includes(first) &&
                around.every((value) => value === first),
          `reload pages around the unread boundary only when needed: ${around}`,
        );
        if (!older && !arrived) {
          check(bottomGap() < 1, "an unchanged tail stays at the bottom");
          const last = row(80);
          last.style.minHeight = `${last.getBoundingClientRect().height + 240}px`;
          viewport().dispatchEvent(new Event("scroll"));
          await until(
            () => bottomGap() < 1,
            () =>
              `the unchanged tail moved ${bottomGap()}px from the bottom when a preview grew`,
          );
          viewport().dispatchEvent(
            new WheelEvent("wheel", { deltaY: -10, bubbles: true }),
          );
          last.style.minHeight = `${last.getBoundingClientRect().height + 120}px`;
          const moved = viewport().scrollTop - 10;
          viewport().scrollTop = moved;
          viewport().dispatchEvent(new Event("scroll"));
          await sleep(120);
          check(
            viewport().scrollTop <= moved + 1,
            "an upward wheel wins over a simultaneous reflow",
          );
        }
      } finally {
        render(null, tests);
        performance.getEntriesByType = entriesByType;
        window.WebSocket = OriginalSocket;
        history.replaceState(entryState, "", url);
        if (savedPosition === null) sessionStorage.removeItem(positionKey);
        else sessionStorage.setItem(positionKey, savedPosition);
      }
    });
  }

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
      return reads.length === 1
        ? pending.promise
        : Promise.resolve({ ok: true });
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
      conversationCovered: false,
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
    function badgeIsCentered() {
      const bounds = row.getBoundingClientRect();
      const top = list.getBoundingClientRect().top + list.clientTop;
      const midpoint =
        (Math.max(bounds.top, top) +
          Math.min(bounds.bottom, top + list.clientHeight)) /
        2;
      const badge = parseFloat(getComputedStyle(row, "::before").top);
      return Math.abs(bounds.top + badge - midpoint) < 1;
    }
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
          pointer("pointermove", 28);
          check(row.hasAttribute("data-reply-swiping"), "the swipe begins");
          check(
            badgeIsCentered(),
            "the badge centers in the visible part of a tall message",
          );
        }
        const previousScrolls = scrolls;
        const previousTop = list.scrollTop;
        collapse.currentTime = 75 * (index + 1);
        await until(
          () => scrolls > previousScrolls && list.scrollTop < previousTop,
        );
        if (index === 0) {
          check(
            row.style.getPropertyValue("--reply-swipe-x") === "28px",
            "the row does not snap back when the timeline scrolls",
          );
          await until(
            badgeIsCentered,
            () => "the badge follows the visible slice during a layout scroll",
          );
        }
        pointer("pointermove", 104 * direction);
        check(
          row.hasAttribute("data-reply-ready") &&
            replies === index &&
            badgeIsCentered(),
          "collapse scrolls do not cancel a horizontal swipe before release",
        );
        pointer("pointerup", 104 * direction);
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
            style: {
              display: "flex",
              flexDirection: "column",
              height: "650px",
            },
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
      check(
        bar(before).left === bar(after).left,
        "connected bar segments align",
      );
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
      new KeyboardEvent("keydown", {
        key: "Home",
        ctrlKey: true,
        bubbles: true,
      }),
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
      conversationCovered: false,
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
      conversationCovered: false,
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
    check(
      !p.current.showJumpToUnread,
      "fallback consumes the unread jump once",
    );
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

  await test("sticker history scrolls smoothly and Jump to bottom reaches the tail", async () => {
    const savedUrl = location.href;
    const savedState = history.state;
    const originalSocket = window.WebSocket;
    const originalFetch = window.fetch;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    history.replaceState(null, "", "#room=stickers");
    const stickerId = "bed9c141-5f2d-4978-b782-131c141d5938";
    const stickerUrl = new URL(`api/media/${stickerId}/file`, serverBaseUrl());
    const canvas = document.createElement("canvas");
    canvas.width = 300;
    canvas.height = 75;
    const bytes = await new Promise((resolve) => canvas.toBlob(resolve));
    let reads = 0;
    let resolutions = 0;
    window.fetch = async (input, options) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === stickerUrl.href) {
        reads++;
        return new Response(bytes, {
          headers: {
            "Content-Type": bytes.type,
            "Content-Length": String(bytes.size),
          },
        });
      }
      if (url.endsWith("/api/media/resolve")) {
        resolutions++;
        return mediaResolution(input, options, {
          library: true,
          size: bytes.size,
          filename: "sticker.png",
        });
      }
      return originalFetch(input, options);
    };
    const all = Array.from({ length: 100 }, (_, index) => ({
      ...message(index + 1),
      markdown: true,
      text: `![sticker](${stickerUrl.pathname})`,
    }));
    const state = {
      ...empty,
      rooms: [
        {
          id: "sticker-scroll-room",
          name: "stickers",
          owner: "alice",
          members: ["alice"],
          permissions: ["r:message.read", "w:message.create"],
          commands: [],
          messages: all.slice(-20),
        },
      ],
      unread: {
        stickers: {
          revision: 1,
          oldest: 1,
          through: 100,
          count: 0,
          first: null,
        },
      },
    };
    window.WebSocket = class {
      static OPEN = 1;
      static CLOSED = 3;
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
    api.botCommands = async (id) => ({ conversation_id: id, bots: [] });
    api.mediaConfig = async () => ({ enabled: false, max_size: 0 });
    api.history = async (view) => ({
      view,
      revision: 1,
      messages: all,
      has_before: false,
      has_after: false,
    });
    const button = () =>
      [...tests.querySelectorAll("button")].find(
        (node) => node.textContent.trim() === "Jump to bottom ↓",
      );
    const sticker = (sequence) =>
      tests.querySelector(`[data-sequence="${sequence}"] img.message-image`);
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
      const viewport = tests.querySelector(".message-list");
      const bottom = () => viewport.scrollHeight - viewport.clientHeight;
      await until(
        () => viewport.querySelector("img.message-image")?.naturalWidth,
      );
      viewport.scrollTop = bottom();
      await until(() => sticker(100)?.naturalWidth);
      await sleep(250);
      const tailSticker = sticker(100);
      viewport.dispatchEvent(
        new WheelEvent("wheel", { deltaY: -100, bubbles: true }),
      );
      viewport.scrollTop = 0;
      await until(
        () => sticker(1)?.naturalWidth && !tailSticker.isConnected && button(),
        () =>
          JSON.stringify({
            top: viewport.scrollTop,
            bottom: bottom(),
            tailMounted: tailSticker.isConnected,
            rows: [...viewport.querySelectorAll("[data-sequence]")].map(
              (row) => row.dataset.sequence,
            ),
            button: button()?.outerHTML,
            reads,
            resolutions,
          }),
      );
      const before = { reads, resolutions };
      const samples = async (start, duration = 550) => {
        const tops = [viewport.scrollTop];
        start();
        const end = performance.now() + duration;
        do {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          tops.push(viewport.scrollTop);
        } while (performance.now() < end);
        return tops;
      };
      function smooth(tops, direction, action) {
        check(
          new Set(tops).size >= 5,
          `${action} moves across multiple frames: ${tops}`,
        );
        check(
          tops.every(
            (top, index) => !index || direction * (top - tops[index - 1]) >= -1,
          ),
          `${action} keeps moving in one direction: ${tops}`,
        );
      }
      const jump = await samples(() => button().click());
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches)
        smooth(jump, 1, "Jump to bottom");
      check(
        Math.abs(viewport.scrollTop - bottom()) <= 1 && !button(),
        "jump reaches the true bottom and hides the control",
      );
      await until(() => sticker(100)?.naturalWidth);
      check(
        sticker(100) !== tailSticker &&
          reads === before.reads &&
          resolutions === before.resolutions,
        `remount creates a new sticker element without another storage read or authorization request: ${JSON.stringify({ before, reads, resolutions })}`,
      );
      const away = bottom() - viewport.clientHeight * 2;
      const up = await samples(
        () => viewport.scrollTo({ top: away, behavior: "smooth" }),
        800,
      );
      smooth(up, -1, "Scrolling up through stickers");
      check(
        Math.abs(viewport.scrollTop - away) <= 1,
        `upward scroll reaches ${away}, got ${viewport.scrollTop}: ${up}`,
      );
      const down = await samples(
        () => viewport.scrollTo({ top: bottom(), behavior: "smooth" }),
        800,
      );
      smooth(down, 1, "Scrolling down through stickers");
      check(
        Math.abs(viewport.scrollTop - bottom()) <= 1,
        "downward scroll reaches the true bottom",
      );
    } finally {
      render(null, tests);
      history.replaceState(savedState, "", savedUrl);
      window.WebSocket = originalSocket;
      window.fetch = originalFetch;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
    }
  });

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
          messages: all
            .slice(-20)
            .map((m) => ({ ...m, id: `${name}-${m.id}` })),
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
        const visibleRow = [
          ...viewport.querySelectorAll("[data-sequence]"),
        ].find(
          (node) =>
            node.getBoundingClientRect().bottom >
            viewport.getBoundingClientRect().top,
        );
        const sequence = Number(visibleRow.dataset.sequence);
        const offset = rowOffset(sequence);
        const choose = (name) =>
          [...tests.querySelectorAll(".sidebar .room-link")].find(
            (node) =>
              node.querySelector(".chat-row-name")?.textContent === name,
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
        tests.querySelector(".conversation-info-trigger").click();
        await until(() => tests.querySelector(".conversation-info"));
        await until(() => !button("Jump to bottom ↓"));
        tests.querySelector(".conversation-info-header > button").click();
        await until(() => !tests.querySelector(".conversation-info"));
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
        check(
          !button("Jump to bottom ↓"),
          "bottom shortcut hides after arrival",
        );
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

  for (const kind of ["image", "legacy file"]) {
    await test(`scrolling up from the bottom restores cached ${kind} geometry`, async () => {
      const tall = document.createElement("canvas");
      tall.width = 140;
      tall.height = 650;
      tall.getContext("2d").fillRect(0, 0, tall.width, tall.height);
      const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106191";
      const href = new URL(`api/media/${id}/file`, document.baseURI);
      const source = new URL("./legacy-source-fixture", document.baseURI);
      const file = {
        media_id: id,
        path: href.pathname,
        filename: "older.custom",
        content_type: "application/octet-stream",
        size: 18,
        expires: null,
        expired: false,
      };
      const sequence = 42;
      const entries = Array.from({ length: 70 }, (_, index) => {
        const item = message(index + 1);
        if (item.sequence === sequence)
          Object.assign(item, {
            markdown: true,
            text:
              kind === "image"
                ? `![Tall image](${tall.toDataURL()})`
                : `[Older source](${href.pathname})`,
          });
        return {
          key: item.id,
          kind: "message",
          order: item.sequence,
          message: item,
        };
      });
      const orig = {
        fetch: window.fetch,
        status: api.mediaStatus,
        peek: api.cachedMediaStatus,
        link: api.fileLink,
      };
      const serviceWorker = Object.getOwnPropertyDescriptor(
        navigator,
        "serviceWorker",
      );
      const delayed = deferred();
      let probes = 0;
      if (kind === "legacy file") {
        Object.defineProperty(navigator, "serviceWorker", {
          configurable: true,
          value: undefined,
        });
        api.mediaStatus = async () => file;
        api.cachedMediaStatus = () => file;
        api.fileLink = async () => ({ url: source.href });
        window.fetch = async (address, options) => {
          if (String(address) !== source.href)
            return orig.fetch(address, options);
          if (new Headers(options?.headers).has("Range") && ++probes > 1)
            await delayed.promise;
          return new Response("key=older-content");
        };
      }
      const timeline = { current: null };
      const historyElement = { current: null };
      const atBottom = { current: false };
      const row = () =>
        tests.querySelector(`[data-virtual-key="m-${sequence}"]`);
      const content = () =>
        kind === "image"
          ? row()?.querySelector(".message-preview.expanded img")?.complete
          : row()?.querySelector(".attachment-document");
      try {
        render(
          h(
            "div",
            { style: "display:flex;height:360px;width:560px" },
            h(MessageList, {
              motionScope: `cached-scroll-${kind}`,
              revision: 1,
              historyReady: true,
              entries,
              username: "alice",
              permissions: [],
              commands: [],
              unreadBoundary: null,
              atBottom,
              historyElement,
              virtualTimeline: timeline,
              end: { current: null },
              onScroll() {},
              onReact() {},
              onEdit: async () => true,
              onReply() {},
              onDelete() {},
              loadSequence() {
                throw new Error("the fixture already has the full history");
              },
            }),
          ),
          tests,
        );
        timeline.current.scrollToSequence(sequence);
        await until(content);
        await until(
          () =>
            !row().querySelector(".collapsible-message").getAnimations()
              .length &&
            Math.abs(
              row().getBoundingClientRect().height -
                (timeline.current.offsetForSequence(sequence + 1) -
                  timeline.current.offsetForSequence(sequence)),
            ) < 1,
        );
        const height = row().getBoundingClientRect().height;
        const viewport = historyElement.current;
        const upFromBottom = async () => {
          timeline.current.scrollToBottom();
          await until(() => !row());
          atBottom.current = false;
          const target =
            viewport.scrollTop +
            timeline.current.offsetForSequence(sequence) +
            (kind === "image" ? 375 : height + 20);
          viewport.scrollTop = target;
          await until(row);
          return target;
        };
        const staysAnchored = async (target) => {
          for (let frame = 0; frame < 15; frame++) {
            await new Promise(requestAnimationFrame);
            const actual = row()?.getBoundingClientRect().height;
            check(
              Math.abs(actual - height) < 1 &&
                Math.abs(viewport.scrollTop - target) < 1,
              `cached ${kind} shifted during upward remount (row ${height} → ${actual}, top ${target} → ${viewport.scrollTop})`,
            );
          }
        };

        await staysAnchored(await upFromBottom());
        if (kind === "legacy file") {
          check(probes === 1, "scrolling reuses the completed text check");
          mediaStatusCache.clear([id]);
          const target = await upFromBottom();
          await until(
            () => probes === 2 && row()?.hasAttribute("data-layout-restoring"),
          );
          check(
            !content(),
            "the preview remains unresolved while the second read is held",
          );
          await staysAnchored(target);
          delayed.resolve();
          await until(content);
          await staysAnchored(target);
        }
      } finally {
        delayed.resolve();
        render(null, tests);
        if (kind === "legacy file") {
          mediaStatusCache.clear([id]);
          api.mediaStatus = orig.status;
          api.cachedMediaStatus = orig.peek;
          api.fileLink = orig.link;
          window.fetch = orig.fetch;
          if (serviceWorker)
            Object.defineProperty(navigator, "serviceWorker", serviceWorker);
          else delete navigator.serviceWorker;
        }
      }
    });
  }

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
            style: {
              height: "300px",
              display: "flex",
              flexDirection: "column",
            },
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
      check(
        beforeUnmount.playState === "idle",
        "unmount cancels the highlight",
      );
      check(listeners.size === 0, "unmount removes preference listeners");
    } finally {
      render(null, tests);
      window.matchMedia = original;
    }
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
            style: {
              height: "350px",
              display: "flex",
              flexDirection: "column",
            },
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
    const row = tests.querySelector(
      `[data-virtual-key="m-${anchor.sequence}"]`,
    );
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
    check(
      viewport.scrollTop === top,
      "backfill does not interrupt the gesture",
    );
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
            style: {
              height: "300px",
              display: "flex",
              flexDirection: "column",
            },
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
    check(
      !log().textContent.trim(),
      "virtual remounts do not announce history",
    );
  });
}
