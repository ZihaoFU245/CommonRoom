import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { MediaCache } from "../../src/features/conversation/mediaCache.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { ManagedAttachment } from "../../src/components/ManagedAttachment.tsx";
import { CollapsibleMessage } from "../../src/components/CollapsibleMessage.tsx";
import {
  ConversationMedia,
  RecentMedia,
  useAttachmentFeed,
} from "../../src/components/ConversationMedia.tsx";
import { ConversationMediaViewer } from "../../src/components/ConversationMediaViewer.tsx";
import { ExternalImage } from "../../src/components/ExternalImage.tsx";
import { MarkdownContent } from "../../src/components/MarkdownContent.tsx";
import { markdownNodes } from "../../src/features/conversation/markdown.ts";
import { api, ApiError } from "../../src/api/client.ts";
import {
  tests,
  sleep,
  check,
  until,
  deferred,
  test,
  empty,
} from "./harness.mjs";

export async function mediaRegressions() {
  await test("Media and Docs tabs, viewer, and cached media reopening", async () => {
    const original = api.attachmentShares;
    const host = document.createElement("div");
    document.body.append(host);
    const cursor = "older";
    const view = "@direct:bob";
    const cacheKey = "test-shared-media";
    const first = {
      media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106178",
      filename: "Shared audio.mp3",
      content_type: "audio/mpeg",
      sender: "bob",
      size: 894,
      message_sequence: 25,
      sent_at: new Date(2026, 6, 14, 0, 5).getTime() / 1000,
      expires_at: null,
    };
    const requests = [];
    const reopened = deferred();
    let jumped;
    api.attachmentShares = async (requestedView, after, _, kind) => {
      check(requestedView === view, "attachments use the selected direct view");
      requests.push([kind, after]);
      if (kind === "docs")
        return {
          items: [
            {
              ...first,
              filename: "Notes.pdf",
              content_type: "application/pdf",
              size: 298630,
            },
            {
              ...first,
              filename: "Notes.md",
              content_type: "text/markdown",
              message_sequence: 24,
            },
            ...[
              "historyCache.ts",
              "index.html",
              "Cargo.toml",
              "build.rs",
              "setup.sh",
              "README.txt",
              "Essay.docx",
            ].map((filename, index) => ({
              ...first,
              filename,
              content_type: filename.endsWith(".html")
                ? "text/html"
                : "application/octet-stream",
              message_sequence: 23 - index,
            })),
          ],
          next_cursor: null,
        };
      if (after === cursor)
        return {
          items: [
            { ...first, filename: "Older audio.mp3", message_sequence: 16 },
            {
              ...first,
              filename: "Previous day.mp3",
              message_sequence: 15,
              sent_at: first.sent_at - 10 * 60,
            },
          ],
          next_cursor: null,
        };
      if (requests.filter(([type]) => type === "media").length > 1)
        return reopened.promise;
      return { items: [first], next_cursor: cursor };
    };
    function Browser() {
      const media = useAttachmentFeed(view, cacheKey, "media", true);
      const [file, setFile] = useState();
      return [
        h(ConversationMedia, { view, cacheKey, media, onOpen: setFile }),
        file &&
          h(ConversationMediaViewer, {
            file,
            onClose: () => setFile(undefined),
            onJump: (sequence) => {
              jumped = sequence;
            },
          }),
      ];
    }
    const open = () => render(h(Browser), host);
    const dialog = () => host.querySelector("dialog[open]");
    const mediaButton = () =>
      host.querySelector('button[aria-label="Open Shared audio.mp3"]');
    try {
      open();
      await until(mediaButton, "shared files");
      check(
        requests.length === 1 && requests[0][0] === "media",
        "Docs waits for tab activation",
      );
      mediaButton().click();
      await until(dialog);
      check(
        dialog().querySelector("time").dateTime ===
          new Date(first.sent_at * 1000).toISOString() &&
          dialog().querySelector("strong").textContent === "bob" &&
          dialog().querySelector('[aria-label="Download Shared audio.mp3"]'),
        "the viewer identifies the sender, shows the send time and offers download",
      );
      dialog()
        .querySelector('button[aria-label="Close media preview"]')
        .click();
      await until(() => !host.querySelector("dialog"));
      mediaButton().click();
      await until(dialog);
      dialog().querySelector('button[aria-label="Go to message"]').click();
      await until(() => !host.querySelector("dialog"));
      check(
        jumped === first.message_sequence,
        "the viewer targets the source sequence",
      );

      const [mediaTab, docsTab] = host.querySelectorAll('[role="tab"]');
      mediaTab.focus();
      mediaTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      if (!("focusGroup" in HTMLElement.prototype))
        check(
          document.activeElement === docsTab,
          "arrow keys move focus to Docs",
        );
      check(
        docsTab.getAttribute("aria-selected") === "false",
        "focus alone leaves Docs inactive",
      );
      docsTab.click();
      await until(() =>
        host.querySelector('[aria-label="Download Notes.pdf"]'),
      );
      check(
        docsTab.getAttribute("aria-selected") === "true" &&
          !mediaButton() &&
          requests[1][0] === "docs",
        "Docs loads its own rows and download actions",
      );
      check(
        host.querySelector('[aria-label="Preview Notes.pdf"]') &&
          host.textContent.includes("299 KB") &&
          host.querySelector(".conversation-media-filename span:last-child")
            .textContent === ".pdf",
        "PDF rows show a preview control, rounded size, and separate extension",
      );
      for (const filename of [
        "historyCache.ts",
        "index.html",
        "Cargo.toml",
        "build.rs",
        "setup.sh",
        "README.txt",
      ])
        check(
          host.querySelector(`[aria-label="Preview ${filename}"]`),
          `${filename} has a plain-text preview`,
        );
      check(
        !host.querySelector('[aria-label="Preview Essay.docx"]'),
        "binary documents have no text preview action",
      );
      const preview = host.querySelector('[aria-label="Preview Notes.md"]');
      const row = preview.closest("li");
      const download = row.querySelector('[aria-label="Download Notes.md"]');
      const hit = (element) => {
        const box = element.getBoundingClientRect();
        return document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
      };
      check(
        download.contains(hit(download)),
        "the download remains a separate action",
      );
      preview.focus();
      check(
        getComputedStyle(preview.querySelector(".picker-icon")).opacity === "1",
        "the eye is visible on keyboard focus",
      );
      const rowHit = hit(row.querySelector(".conversation-media-document"));
      check(rowHit === preview, "the preview action covers the row content");
      rowHit.click();
      await until(dialog);
      check(
        dialog().getAttribute("aria-label") === "Notes.md",
        "the row opens its preview",
      );
      dialog()
        .querySelector('button[aria-label="Close media preview"]')
        .click();
      await until(() => !host.querySelector("dialog"));
      mediaTab.click();
      await until(mediaButton);
      host.querySelector(".conversation-media-more").click();
      await until(
        () => host.textContent.includes("Older audio.mp3"),
        "older files",
      );
      check(requests[2][1] === cursor, "older media loads on request");
      const days = host.querySelectorAll(".conversation-media-day");
      const dateLabel = new Intl.DateTimeFormat(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      });
      check(
        days.length === 2 &&
          days[0].querySelectorAll("li").length === 2 &&
          days[0].querySelector("h2").textContent ===
            dateLabel.format(new Date(first.sent_at * 1000)) &&
          days[1].querySelector("h2").textContent ===
            dateLabel.format(new Date((first.sent_at - 10 * 60) * 1000)) &&
          !host.querySelector(".conversation-media-thumbnail time"),
        "paging preserves day headings and leaves the gallery tiles free of timestamps",
      );
      render(null, host);
      open();
      check(
        mediaButton(),
        "cached metadata renders as soon as the list reopens",
      );
      await until(() => requests.length === 4, "cached page revalidation");
      reopened.reject(new ApiError(403, "Conversation unavailable."));
      await until(
        () => host.textContent.includes("Conversation unavailable."),
        "access failure",
      );
      check(!mediaButton(), "a denied revalidation clears the file list");
    } finally {
      render(null, host);
      host.remove();
      api.attachmentShares = original;
    }
  });

  await test("media wall packs varied tile ratios and grows on wider screens", async () => {
    const host = document.createElement("div");
    host.style.width = "717px";
    document.body.append(host);
    const original = api.attachmentShares;
    api.attachmentShares = async () => ({
      items: Array.from({ length: 8 }, (_, index) => ({
        media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106178",
        filename: `Recording ${index}.mp3`,
        content_type: "audio/mpeg",
        sender: "bob",
        size: 900,
        sent_at: 1784000000,
        message_sequence: 25 - index,
      })),
      next_cursor: null,
    });
    function Wall() {
      const media = useAttachmentFeed("room", "test-media-wall", "media", true);
      return [
        h(RecentMedia, { feed: media, onOpen() {} }),
        h(ConversationMedia, {
          view: "room",
          cacheKey: "test-media-wall",
          media,
          onOpen() {},
        }),
      ];
    }
    const grid = () => host.querySelector(".conversation-media-grid");
    const columns = () =>
      getComputedStyle(grid()).gridTemplateColumns.split(" ").length;
    try {
      render(h(Wall), host);
      await until(grid);
      const strip = host.querySelector(".conversation-media-strip");
      strip.scrollLeft = 60;
      check(
        getComputedStyle(strip).scrollbarWidth === "none" &&
          strip.scrollLeft > 0,
        "the recent strip can scroll with its scrollbar hidden",
      );
      const tiles = grid().querySelectorAll("button");
      tiles[0].style.setProperty("--media-ratio", "0.65");
      tiles[1].style.setProperty("--media-ratio", "2");
      tiles[2].style.setProperty("--media-ratio", "1.8");
      await until(() => {
        const short = tiles[1].getBoundingClientRect();
        const tall = tiles[0].getBoundingClientRect();
        const next = tiles[3].getBoundingClientRect();
        return (
          Math.abs(short.width / short.height - 2) < 0.02 &&
          next.top > short.bottom &&
          next.top < tall.bottom
        );
      });
      check(columns() === 3, "the commented viewport fits three columns");
      host.style.width = "1200px";
      await until(() => columns() === 5);
    } finally {
      render(null, host);
      host.remove();
      api.attachmentShares = original;
    }
  });

  await test("Markdown attachments render inside the preview dialog", async () => {
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    const originalFetch = window.fetch;
    const originalFileLink = api.fileLink;
    const remote = new URL("/fixtures/attachment-source", location.origin).href;
    const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106179";
    const markdown =
      "# Preview heading\n\n**Formatted text**\n\n<details>Literal HTML</details>";
    let payload = markdown;
    let sourceReads = 0;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    api.fileLink = async () => ({ url: remote });
    window.fetch = async (address, options) =>
      String(address) === remote
        ? (sourceReads++, new Response(payload))
        : mediaResolution(address, options, {
            filename: "notes.md",
            content_type: "application/octet-stream",
          });
    function openFile(filename, contentType) {
      render(
        h(ConversationMediaViewer, {
          file: {
            media_id: id,
            filename,
            content_type: contentType,
            size: 80,
            sender: "bob",
            sent_at: 1784000000,
            message_sequence: 20,
          },
          onClose() {},
          onJump() {},
        }),
        tests,
      );
    }
    try {
      openFile("notes.md", "application/octet-stream");
      await until(
        () =>
          tests.querySelector(".conversation-media-markdown h1")
            ?.textContent === "Preview heading",
      );
      const article = tests.querySelector(".conversation-media-markdown");
      check(
        article.querySelector("strong").textContent === "Formatted text",
        "Markdown renders through the existing parser",
      );
      check(
        !article.querySelector("details") &&
          article.textContent.includes("<details>"),
        "raw HTML stays text",
      );
      const toggle = tests.querySelector(
        'button[aria-label="Markdown source"]',
      );
      toggle.focus();
      const hint = toggle.nextElementSibling;
      check(
        getComputedStyle(hint).visibility === "visible",
        "toolbar hints show on keyboard focus",
      );
      toggle.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
      await until(() => getComputedStyle(hint).visibility === "hidden");
      toggle.click();
      const code = () => article.querySelector("pre code");
      await until(code);
      check(
        code().textContent === markdown &&
          toggle.getAttribute("aria-pressed") === "true",
        "the switch shows literal Markdown source",
      );
      toggle.click();
      await until(() => article.querySelector("h1"));
      check(
        sourceReads === 1,
        "switching the preview does not fetch the file again",
      );
      render(null, tests);
      payload = "<main>\n\t<strong>Literal HTML</strong>\n</main>\n";
      openFile("index.html", "text/html");
      const source = () =>
        tests.querySelector(".conversation-media-markdown pre code");
      await until(source);
      check(
        source().textContent === payload &&
          source().children.length === 0 &&
          !tests.querySelector('button[aria-label="Markdown source"]'),
        "plain-text preview displays literal HTML and preserves whitespace",
      );
      render(null, tests);
      payload = new Uint8Array([65, 0, 66]);
      openFile("mislabeled.txt", "application/octet-stream");
      await until(() =>
        tests.textContent.includes("This file does not look like plain text."),
      );
      check(
        !source(),
        "binary bytes are rejected even when the extension looks like text",
      );
    } finally {
      render(null, tests);
      window.fetch = originalFetch;
      api.fileLink = originalFileLink;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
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
            h(
              "div",
              { "data-attachment": true, style: "height:180px" },
              "Ready",
            ),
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
              tests
                .querySelector(".collapsible-message")
                .getBoundingClientRect().height - height,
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
            h(MarkdownContent, {
              nodes: markdownNodes(markdown),
              mentions: [],
            }),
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
          .querySelector(
            '[aria-label="Retry image"] img.attachment-expired-icon',
          )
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
    check(
      tests.querySelector("img"),
      "embedded raster images remain immediate",
    );
  });
}
