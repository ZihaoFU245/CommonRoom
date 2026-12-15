import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { MediaCache } from "../../src/features/conversation/mediaCache.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { ManagedAttachment } from "../../src/components/ManagedAttachment.tsx";
import { ConsoleMessage } from "../../src/components/ConsoleMessage.tsx";
import { messageDate } from "../../src/features/conversation/messages.ts";
import { CollapsibleMessage } from "../../src/components/CollapsibleMessage.tsx";
import {
  ConversationMedia,
  RecentMedia,
  useAttachmentFeed,
} from "../../src/components/ConversationMedia.tsx";
import {
  ConversationMediaViewer,
  MediaThumbnail,
} from "../../src/components/ConversationMediaViewer.tsx";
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
  dismissDialogBackdrop,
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

  await test("media thumbnails reserve space and request images on intersection", async () => {
    const host = document.createElement("div");
    const content = document.createElement("div");
    host.style.cssText = "width: 120px; height: 150px; overflow: auto";
    content.style.paddingTop = "1000px";
    host.append(content);
    document.body.append(host);
    const worker = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    const load = httpImageCache.load;
    let reads = 0;
    try {
      Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: undefined,
      });
      httpImageCache.load = async () => {
        reads++;
        return URL.createObjectURL(
          new Blob(
            [
              '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"/>',
            ],
            { type: "image/svg+xml" },
          ),
        );
      };
      render(
        h(MediaThumbnail, {
          file: {
            media_id: "d5cd8a44-d8b7-4c63-91fe-3cc63f106178",
            filename: "Photo.png",
            content_type: "image/png",
          },
          onOpen() {},
        }),
        content,
      );
      const tile = content.querySelector("button");
      const before = tile.getBoundingClientRect();
      await sleep(100);
      check(
        before.height > 0 && reads === 0,
        "the offscreen tile reserves space without a request",
      );
      host.scrollTop = content.scrollHeight;
      const image = () => tile.querySelector("img");
      await until(() => image()?.naturalWidth === 120);
      const after = image().getBoundingClientRect();
      check(
        reads === 1 &&
          image().loading !== "lazy" &&
          before.width === after.width &&
          before.height === after.height,
        "one visible image request fills the reserved space",
      );
    } finally {
      render(null, content);
      host.remove();
      httpImageCache.load = load;
      if (worker) Object.defineProperty(navigator, "serviceWorker", worker);
      else delete navigator.serviceWorker;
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
      // The five smaller mobile tiles may all fit at the wall's desktop width.
      strip.style.maxWidth = "620px";
      strip.scrollLeft = 60;
      check(
        getComputedStyle(strip).scrollbarWidth === "none" &&
          strip.scrollLeft > 0,
        "the recent strip can scroll with its scrollbar hidden",
      );
      strip.style.removeProperty("max-width");
      const initialColumns = columns();
      const tiles = grid().querySelectorAll("button");
      tiles[0].style.setProperty("--media-ratio", "0.65");
      tiles[1].style.setProperty("--media-ratio", "2");
      tiles[2].style.setProperty("--media-ratio", "1.8");
      await until(() => {
        const short = tiles[1].getBoundingClientRect();
        const tall = tiles[0].getBoundingClientRect();
        const next = tiles[initialColumns].getBoundingClientRect();
        return (
          Math.abs(short.width / short.height - 2) < 0.02 &&
          next.top > short.bottom &&
          next.top < tall.bottom
        );
      });
      host.style.width = "1200px";
      await until(() => columns() > initialColumns);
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
          tests.querySelector("[data-attachment]"),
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

  await test("transcript attachments choose image, document, and PDF previews", async () => {
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    const status = api.mediaStatus;
    const fileLink = api.fileLink;
    const fetch = window.fetch;
    const open = window.open;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";
    const path = new URL(`api/media/${id}/file`, document.baseURI).pathname;
    const image = new URL("../../src/assets/commonroom.svg", import.meta.url)
      .href;
    const source = new URL("/fixtures/attachment-source", location.origin).href;
    const download = `${source}?download=true`;
    let contentType;
    let library;
    let filename;
    let payload;
    let popupArgs;
    let pdfUrl;
    let pdfBytes = 0;
    const size = () => (filename?.endsWith(".pdf") ? payload.length : 80);
    let probedRange;
    api.mediaStatus = async () => ({
      media_id: id,
      path,
      filename,
      content_type: contentType,
      library,
      size: size(),
      expires: null,
      expired: false,
    });
    api.fileLink = async (_, _signal, save) => ({
      url: save ? download : contentType === "image/svg+xml" ? image : source,
    });
    window.fetch = async (address, options) => {
      if (String(address).startsWith(new URL(path, location.href).href))
        return new Response(payload);
      if (String(address) === source) {
        const range = new Headers(options?.headers).get("Range");
        if (range) probedRange = range;
        if (filename.endsWith(".pdf") && range) {
          const [start, end] = range.slice(6).split("-").map(Number);
          pdfBytes += end - start + 1;
          return new Response(payload.slice(start, end + 1), {
            status: 206,
            headers: {
              "Content-Range": `bytes ${start}-${end}/${payload.length}`,
            },
          });
        }
        return new Response(payload);
      }
      if (!String(address).endsWith("/api/media/resolve"))
        return fetch(address, options);
      return mediaResolution(address, options, {
        filename,
        size: size(),
        content_type: contentType,
      });
    };
    window.open = (...args) => {
      popupArgs = args;
      return {
        location: {
          replace(url) {
            pdfUrl = url;
          },
        },
        close() {},
      };
    };
    function draw(
      name,
      mime,
      hint = "",
      allowAttachmentHtml = true,
      markdown = `[${name}](${path}${hint})`,
    ) {
      render(null, tests);
      mediaStatusCache.clear([id]);
      filename = name;
      contentType = mime;
      render(
        h(MarkdownContent, {
          nodes: markdownNodes(markdown),
          mentions: [],
          allowAttachmentHtml,
        }),
        tests,
      );
    }
    const preview = () =>
      tests.querySelector(`button[aria-label="Preview ${filename}"]`);
    const viewer = () =>
      document.querySelector(".conversation-media-viewer[open]");
    try {
      draw("drawing.svg", "image/svg+xml", ' "media:svg"');
      await until(
        () => tests.querySelector('img[alt="drawing.svg"]')?.naturalWidth,
      );
      check(
        !tests.querySelector(".html-gate"),
        "legacy SVG links render as images",
      );
      const canvas = document.createElement("canvas");
      canvas.width = 300;
      canvas.height = 200;
      payload = await new Promise((resolve) => canvas.toBlob(resolve));
      httpImageCache.invalidate();
      const raster = "photo.png";
      const markdown = `![${raster}](${path})`;
      draw(raster, "image/png", "", true, markdown);
      const inline = () => tests.querySelector("img.message-image");
      await until(
        () =>
          inline()?.naturalWidth === 300 &&
          inline().getAttribute("aria-haspopup") &&
          inline().getBoundingClientRect().width === 300,
      );
      const originalSize = inline().getBoundingClientRect();
      check(
        originalSize.width === 300 &&
          originalSize.height === 200 &&
          !inline().closest("a, button"),
        "ordinary attachments retain their inline size and image markup",
      );
      inline().focus();
      inline().click();
      await until(() => viewer()?.querySelector("img")?.naturalWidth === 300);
      const dialog = viewer();
      dialog.querySelector('[aria-label="Close media preview"]').click();
      await until(() => !dialog.isConnected);
      check(
        document.activeElement === inline(),
        "closing restores image focus",
      );
      inline().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      await until(viewer);
      viewer().close();
      await until(() => !viewer());
      library = true;
      draw(raster, "image/png", "", true, markdown);
      await until(
        () => inline()?.naturalWidth && inline().closest("[data-sticker]"),
      );
      const stickerSize = inline().getBoundingClientRect();
      check(
        Math.abs(stickerSize.width - 160) < 1 &&
          Math.abs(stickerSize.height - 160 * (200 / 300)) < 1,
        `stickers fit the cap without distorting their proportions (${stickerSize.width} × ${stickerSize.height})`,
      );
      library = undefined;
      render(null, tests);
      httpImageCache.invalidate();
      draw("Download the original", "image/png");
      await until(() =>
        tests.querySelector(".managed-attachment[aria-busy=false] a"),
      );
      check(
        tests.querySelector(".managed-attachment a").textContent ===
          "Download the original" && !tests.querySelector("img"),
        "authored raster download links keep their label and action",
      );
      payload = "# Transcript preview";
      draw("notes.md", "application/octet-stream");
      await until(preview);
      preview().click();
      await until(
        () =>
          viewer()?.querySelector("article h1")?.textContent ===
          "Transcript preview",
      );
      viewer().querySelector('[aria-label="Close media preview"]').click();
      await until(() => !viewer());

      payload = "const ready = true;";
      draw("historyCache.ts", "application/octet-stream");
      await until(preview);
      preview().click();
      await until(
        () => viewer()?.querySelector("pre code")?.textContent === payload,
      );
      viewer().querySelector('[aria-label="Close media preview"]').click();
      await until(() => !viewer());

      payload = "example.property=enabled";
      for (const [name, type] of [
        ["legacy.properties", "application/octet-stream"],
        ["older.unfamiliar", "application/octet-stream"],
        ["unfamiliar.custom", "text/plain"],
      ]) {
        draw(name, type);
        await until(preview);
        preview().click();
        await until(
          () => viewer()?.querySelector("pre code")?.textContent === payload,
        );
        const dialog = viewer();
        dialog.querySelector('[aria-label="Close media preview"]').click();
        await until(() => !dialog.isConnected);
      }

      check(
        probedRange === "bytes=0-4095",
        "legacy text detection reads a bounded prefix",
      );
      probedRange = undefined;
      payload = new Uint8Array([65, 0, 66]);
      draw("older.data", "application/octet-stream");
      await until(
        () => probedRange && tests.querySelector(".managed-attachment a"),
      );
      check(
        !preview() &&
          tests.querySelector(".managed-attachment a").textContent ===
            "older.data",
        "legacy binary files keep their download link",
      );

      // A valid cross-reference table lets PDF.js skip the unused middle of the file.
      const pages = Array.from({ length: 1000 }, (_, i) => `${i + 3} 0 R`);
      payload = "%PDF-1.7\n";
      const offsets = [];
      function object(body) {
        offsets.push(String(payload.length).padStart(10, "0") + " 00000 n \n");
        payload += `${offsets.length} 0 obj << ${body} >> endobj\n`;
      }
      object("/Type /Catalog /Pages 2 0 R");
      object(`/Type /Pages /Kids [${pages.join(" ")}] /Count ${pages.length}`);
      pages.forEach(() =>
        object(
          `/Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] /Contents ${pages.length + 3} 0 R`,
        ),
      );
      function stream(content) {
        offsets.push(String(payload.length).padStart(10, "0") + " 00000 n \n");
        payload += `${offsets.length} 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`;
      }
      stream("1 0 0 rg 0 0 200 300 re f");
      stream(" ".repeat(2 * 1024 * 1024));
      const xref = payload.length;
      const count = offsets.length + 1;
      payload += `xref\n0 ${count}\n0000000000 65535 f \n${offsets.join("")}trailer << /Root 1 0 R /Size ${count} >>\nstartxref\n${xref}\n%%EOF`;
      const longName =
        "Faculty of Science Bachelor level courses for exchange students 2026–2027.pdf";
      draw(longName, "application/octet-stream");
      tests.style.inlineSize = "280px";
      await until(
        () => preview() && tests.querySelector("a")?.href === download,
      );
      check(
        tests.querySelector("a").textContent === "Download",
        "PDF has a separate download",
      );
      function checkFileRow(name) {
        const row = tests.querySelector(".attachment-file-controls");
        const filename = row.querySelector(".attachment-filename");
        const stem = filename.firstElementChild;
        const actions = row.querySelector(".attachment-file-actions");
        const first = actions.firstElementChild.getBoundingClientRect();
        const last = actions.lastElementChild.getBoundingClientRect();
        const extension = document.createRange();
        extension.selectNodeContents(filename.lastChild);
        const suffix = extension.getBoundingClientRect();
        check(
          filename.textContent === name &&
            filename.title === name &&
            stem.scrollWidth > stem.clientWidth &&
            getComputedStyle(stem).textOverflow === "ellipsis" &&
            suffix.right <= filename.getBoundingClientRect().right + 1,
          "only the filename stem truncates and the complete extension stays visible",
        );
        check(
          Math.abs(last.right - row.getBoundingClientRect().right) <= 1 &&
            Math.abs(first.top - last.top) <= 1 &&
            suffix.right <= first.left,
          "attachment actions stay together on the right of the filename",
        );
      }
      checkFileRow(longName);
      preview().click();
      const page = (number) =>
        viewer()?.querySelector(`canvas[aria-label="Page ${number}"]`);
      const painted = (number) => {
        const canvas = page(number);
        if (!canvas || canvas.height <= canvas.width) return false;
        const [red, green, blue, alpha] = canvas
          .getContext("2d")
          .getImageData(1, 1, 1, 1).data;
        return red === 255 && !green && !blue && alpha === 255;
      };
      await until(
        () => painted(1),
        () => viewer()?.textContent,
      );
      const pdfDialog = viewer();
      check(
        !pdfDialog.querySelector(".pdf-controls") &&
          !pdfDialog.querySelector('[aria-label="Next page"]'),
        "PDF scrolling uses the full preview without a footer",
      );
      const scroller = pdfDialog.querySelector(".pdf-scroll");
      scroller.scrollTop = scroller.scrollHeight;
      await until(
        () => painted(1000),
        () => pdfDialog.textContent,
      );
      check(
        !popupArgs &&
          !page(1) &&
          pdfDialog.querySelectorAll("canvas").length < 8 &&
          pdfBytes > 0 &&
          pdfBytes < payload.length,
        `long PDF: ${pdfBytes} of ${payload.length} bytes, ${pdfDialog.querySelectorAll("canvas").length} canvases, first ${!!page(1)}`,
      );
      pdfDialog
        .querySelector('[aria-label="Open PDF in new tab"] .reply-icon')
        .click();
      await until(() => pdfUrl);
      const opened = await fetch(pdfUrl);
      check(
        popupArgs[1] === "_blank" &&
          opened.headers.get("Content-Type") === "application/pdf" &&
          pdfDialog.open,
        "only the reply icon opens the browser PDF viewer",
      );
      URL.revokeObjectURL(pdfUrl);
      pdfDialog.querySelector('[aria-label="Close media preview"]').click();
      await until(() => !pdfDialog.isConnected);
      const htmlName =
        "Long source filename for checking the attached HTML control layout.html";
      payload =
        '<!doctype html><html><body><h1 style="height: 500px">Attachment preview</h1></body></html>';
      draw(htmlName, "text/html", ' "media:html"');
      await until(
        () => preview() && tests.querySelector("a")?.href === download,
      );
      checkFileRow(htmlName);
      check(
        tests.querySelector("a").textContent === "Download" &&
          !tests.querySelector(".html-gate, iframe"),
        "HTML uses the shared file row with no inline renderer",
      );
      const renderButton = () =>
        viewer()?.querySelector('button[aria-label="Render HTML"]');
      const frame = () => viewer()?.querySelector("iframe");
      const hasSource = () =>
        viewer()?.querySelector("pre code")?.textContent === payload;
      const close = async () => {
        const dialog = viewer();
        dialog.querySelector('[aria-label="Close media preview"]').click();
        await until(() => !dialog.isConnected);
      };
      preview().click();
      await until(hasSource);
      check(
        renderButton().getAttribute("aria-pressed") === "false" && !frame(),
        "HTML preview starts in source mode",
      );
      const switchHint = renderButton().closest(".conversation-media-hint");
      check(
        renderButton().closest(".conversation-media-viewer-bar") &&
          renderButton().querySelector(".conversation-media-switch-icon") &&
          switchHint.nextElementSibling.querySelector(
            `[aria-label="Download ${htmlName}"]`,
          ) &&
          !viewer().querySelector("article button"),
        "HTML uses the shared switch icon beside Download in the toolbar",
      );
      renderButton().click();
      await until(
        () => parseFloat(frame()?.style.height) >= 500,
        () => viewer()?.innerHTML ?? "",
      );
      check(
        frame().getAttribute("sandbox") === "allow-scripts" &&
          renderButton().getAttribute("aria-pressed") === "true" &&
          !hasSource(),
        "only an explicit click opens the isolated HTML render",
      );
      renderButton().click();
      await until(() => hasSource() && !frame());
      renderButton().click();
      await until(frame);
      await close();
      preview().click();
      await until(hasSource);
      check(!frame(), "reopening HTML preview resets to source");
      await close();
      draw(htmlName, "text/html", ' "media:html"', false);
      await until(preview);
      preview().click();
      await until(hasSource);
      check(
        !renderButton() && !frame(),
        "disabled Allow HTML still permits source preview",
      );
      await close();
    } finally {
      render(null, tests);
      tests.style.removeProperty("inline-size");
      httpImageCache.invalidate();
      mediaStatusCache.clear([id]);
      api.mediaStatus = status;
      api.fileLink = fileLink;
      window.fetch = fetch;
      window.open = open;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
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
    const change = tests.querySelector('button[aria-label="Change avatar"]');
    const action = (label) =>
      document.querySelector(
        `.message-action-menu button[aria-label="${label}"]`,
      );
    change.click();
    await until(() => action("Set avatar URL"));
    check(
      action("Upload") && action("Remove")?.disabled,
      "the avatar menu offers Upload, Set and Remove with no avatar to remove",
    );
    action("Set avatar URL").click();
    await until(() => tests.querySelector("#avatar-url"));
    tests
      .querySelector("#avatar-url")
      .form.querySelector('[type="button"]')
      .click();
    await until(() => !tests.querySelector("#avatar-url"));
    const file = tests.querySelector('input[type="file"]');
    let pickerRequests = 0;
    file.addEventListener("click", () => pickerRequests++);
    change.click();
    await until(() => action("Upload"));
    action("Upload").click();
    const dialog = () => tests.querySelector(".room-avatar-dialog[open]");
    await until(() => !action("Upload"));
    check(
      pickerRequests === 1 && !dialog(),
      "Upload activates the file input directly with no intermediate dialog",
    );
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "avatar.png", { type: "image/png" }));
    file.files = transfer.files;
    file.dispatchEvent(new Event("change", { bubbles: true }));
    await until(dialog);
    check(
      dialog().querySelector(".avatar-crop canvas") &&
        !dialog().textContent.includes("Choose image"),
      "selecting a file opens the shared dialog directly at the crop step",
    );
    for (let frame = 0; frame < 3; frame++) {
      check(
        dialog().getAnimations({ subtree: true }).length === 0,
        "the profile crop dialog opens without animation",
      );
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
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
      dialog().querySelector(".avatar-crop canvas") === crop,
      "the same crop can be retried without selecting a file again",
    );
    dialog().close();
    await until(() => !tests.querySelector(".avatar-crop"));
    check(document.activeElement === change, "closing restores pencil focus");
  });

  await test("room avatar permissions gate the guided 1080px upload", async () => {
    const { RoomAvatar } = await import("../../src/components/RoomAvatar.tsx");
    const room = { id: "room-avatar-test", name: "room" };
    const renderRoom = (permissions) =>
      render(
        h(RoomAvatar, { room: { ...room, permissions }, title: "#room" }),
        tests,
      );
    const allocations = [];
    const requests = [];
    const avatar = "/api/avatars/d523cd43-d121-4f4b-8d85-a10673cc618f/file";
    api.allocateAvatar = async (size, _signal, _uploadId, roomId) => {
      allocations.push([size, roomId]);
      throw new ApiError(503, "Avatar storage unavailable.");
    };
    api.abandonMedia = async () => ({ ok: true });
    renderRoom([]);
    const trigger = tests.querySelector(".room-avatar-trigger");
    trigger.focus();
    check(
      trigger.title.includes("Right-click") && trigger.tagName !== "BUTTON",
      "the avatar placeholder has a hover hint without a button wrapper",
    );
    const mobileClose = matchMedia(
      "(max-width: 700px), (hover: none) and (pointer: coarse)",
    ).matches;
    const contextClick = (element) =>
      element.dispatchEvent(
        new PointerEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          pointerType: "mouse",
          clientX: 120,
          clientY: 120,
        }),
      );
    const actions = () =>
      document.querySelector(
        '.message-action-items[aria-label="Room avatar actions"]',
      );
    const action = (label) =>
      [...actions().querySelectorAll("button")].find(
        (button) => button.textContent.trim() === label,
      );
    const permissionPrompt = () =>
      tests.querySelector("dialog[open] code")?.closest("dialog");
    check(
      !tests.innerText.includes("w:room.avatar"),
      "the idle avatar shows no permission message",
    );
    contextClick(trigger);
    await until(actions, () => "opening actions before an avatar exists");
    check(
      actions().querySelectorAll("button").length === 1,
      "an empty avatar offers only Upload",
    );
    const dialog = () => tests.querySelector(".room-avatar-dialog[open]");
    action("Upload").click();
    await until(permissionPrompt);
    check(
      permissionPrompt().querySelector("code").textContent ===
        "w:room.avatar" &&
        !dialog() &&
        !allocations.length,
      "Upload prompts for permission without starting an upload",
    );
    permissionPrompt().querySelector("button").click();
    await until(
      () => !permissionPrompt() && document.activeElement === trigger,
    );
    renderRoom(["w:room.avatar"]);
    contextClick(trigger);
    await until(actions);
    action("Upload").click();
    await until(dialog);
    check(
      dialog().textContent.includes("Choose image"),
      "upload opens a guided dialog",
    );
    check(
      dialog().querySelector(".info-mobile-close").checkVisibility() ===
        mobileClose &&
        dialog().matches(".conversation-management-dialog") &&
        getComputedStyle(dialog().querySelector(".avatar-menu")).alignItems ===
          "center",
      "upload uses the Info dialog style and aligned chooser",
    );
    dismissDialogBackdrop(dialog());
    await until(
      () =>
        !dialog() &&
        !tests.querySelector(".room-avatar-dialog .avatar-settings"),
    );
    check(
      document.activeElement === trigger,
      "dismissing from the backdrop returns focus to the avatar",
    );
    trigger.click();
    await until(dialog);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "room.png", { type: "image/png" }));
    const input = dialog().querySelector('input[type="file"]');
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const confirm = () =>
      [...dialog().querySelectorAll("button")].find(
        (button) => button.textContent.trim() === "Confirm and upload",
      );
    await until(() => confirm() && !confirm().disabled);
    const crop = dialog().querySelector(".avatar-crop canvas");
    check(
      crop.width === 1080 &&
        crop.height === 1080 &&
        getComputedStyle(crop).justifySelf === "center",
      "room uploads use the larger centered square crop",
    );
    confirm().click();
    await until(
      () => allocations.length && dialog().querySelector('[role="alert"]'),
    );
    check(
      allocations.every(([size, id]) => size > 0 && id === room.id),
      "allocation targets the room",
    );
    const originalXHR = window.XMLHttpRequest;
    const fetch = window.fetch;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    window.fetch = async (address, options) => {
      if (String(address).endsWith(avatar)) return new Response(blob);
      if (String(address).endsWith("/api/media/resolve"))
        return mediaResolution(address, options, {
          content_type: "image/png",
          size: blob.size,
        });
      return fetch(address, options);
    };
    window.XMLHttpRequest = class {
      status = 200;
      open() {}
      setRequestHeader() {}
      send() {
        queueMicrotask(() => this.onload());
      }
    };
    api.allocateAvatar = async () => ({
      media_id: "room-photo",
      upload: { url: "/staging", headers: {} },
    });
    api.completeAvatar = async (id, _signal, roomId) => {
      check(
        id === "room-photo" && roomId === room.id,
        "completion targets the room",
      );
      return { path: avatar };
    };
    try {
      await until(() => !confirm().disabled);
      confirm().click();
      await until(() => !dialog());
      const activeAvatar = () =>
        tests.querySelector(".room-avatar-trigger:not([hidden])");
      await until(() => activeAvatar()?.tagName === "IMG");
      const image = activeAvatar();
      const { width, height } = image.getBoundingClientRect();
      check(
        width === 96 && height === 96 && !image.closest("button"),
        "the image itself fills the avatar slot and opens actions",
      );
      image.click();
      const preview = () =>
        tests.querySelector(".conversation-avatar-dialog[open]");
      await until(preview);
      const cross = preview().querySelector(".info-mobile-close");
      check(
        !actions() && cross.checkVisibility() === mobileClose,
        "left click opens the preview and the cross appears on mobile",
      );
      if (mobileClose) {
        cross.focus();
        check(
          getComputedStyle(cross).outlineStyle === "none",
          "the mobile cross has no focus outline",
        );
        cross.click();
      } else dismissDialogBackdrop(preview());
      await until(() => !preview());
      const touch = (type, x = 120) =>
        image.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 1,
            pointerType: "touch",
            clientX: x,
            clientY: 120,
          }),
        );
      if (mobileClose) {
        touch("pointerdown");
        touch("pointermove", 150);
        await sleep(520);
        check(!actions(), "panning the photo does not open its menu");
        touch("pointerup");
        touch("pointerdown");
        await until(actions, () => "holding the avatar opens the action menu");
        touch("pointerup");
        image.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            detail: 1,
          }),
        );
        check(!preview(), "releasing the long press does not open the preview");
      } else {
        contextClick(image);
        await until(
          actions,
          () => "right-clicking the avatar opens the action menu",
        );
      }
      check(
        action("Upload") &&
          action("Remove") &&
          actions().children.length === 2 &&
          !actions().contains(document.activeElement) &&
          !preview() &&
          (mobileClose || actions().closest(".chat-action-menu")),
        "actions reuse the sidebar menu without focusing its first row on pointer open",
      );
      api.updateRoom = async (...args) => {
        requests.push(args);
      };
      renderRoom([]);
      action("Remove").click();
      await until(permissionPrompt);
      check(
        requests.length === 0 && activeAvatar() === image,
        "Remove prompts for permission and preserves the room avatar",
      );
      permissionPrompt().querySelector("button").click();
      await until(() => !permissionPrompt());
      renderRoom(["w:room.avatar"]);
      contextClick(image);
      await until(actions);
      const removalConfirmation = () =>
        tests.querySelector("dialog.delete-confirmation[open]");
      action("Remove").click();
      await until(removalConfirmation);
      const cancel = removalConfirmation().querySelector('[value="cancel"]');
      check(
        document.activeElement === cancel && requests.length === 0,
        "Remove opens a confirmation with Cancel focused before sending a request",
      );
      cancel.click();
      await until(() => !removalConfirmation());
      check(
        activeAvatar() === image && requests.length === 0,
        "Cancel keeps the current avatar without sending a request",
      );
      contextClick(image);
      await until(actions);
      action("Remove").click();
      await until(removalConfirmation);
      removalConfirmation().querySelector('[value="remove"]').click();
      await until(
        () =>
          activeAvatar()?.tagName === "SPAN" &&
          activeAvatar().getAttribute("aria-busy") === "false",
      );
      contextClick(activeAvatar());
      await until(actions, () => "opening actions after removing the photo");
      check(
        requests.length === 1 &&
          requests[0][0] === room.id &&
          requests[0][1].action === "remove_avatar" &&
          requests[0][1].avatar === avatar &&
          !action("Remove"),
        "Remove clears the selected photo and restores Upload-only actions",
      );
    } finally {
      render(null, tests);
      window.XMLHttpRequest = originalXHR;
      window.fetch = fetch;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
      httpImageCache.invalidate();
    }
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

  await test("image-only messages bypass folding with their original markup", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 640;
    canvas.getContext("2d").fillRect(0, 0, 80, 640);
    const tall = canvas.toDataURL();
    const first = `![Tall image](${tall})`;
    const previousWidth = tests.style.width;
    tests.style.width = "320px";
    function draw(text) {
      render(
        h(ConsoleMessage, {
          message: {
            id: "image-only",
            from: "alice",
            text,
            time: 1,
            sequence: 1,
            mentions: [],
            markdown: true,
          },
          self: "alice",
          date: messageDate(1),
          grouped: true,
          expanded: false,
          onExpandedChange() {},
        }),
        tests,
      );
    }
    const fold = () => tests.querySelector(".message-expand-toggle");
    const images = () => [...tests.querySelectorAll(".message-markdown img")];
    try {
      draw(first);
      await until(
        () =>
          images()[0]?.naturalHeight === 640 &&
          tests.querySelector(".message-preview.expanded"),
      );
      check(
        !fold() &&
          images()[0].parentElement.matches("p") &&
          images()[0].getBoundingClientRect().height === 500,
        "the original tall image is visible without Show more",
      );

      draw(`${first}

![Second image](${tall})`);
      await until(() => images().length === 2);
      check(
        !fold() && images().every((image) => image.parentElement.matches("p")),
        "multiple images retain their original Markdown paragraphs",
      );

      draw(`[${first}](https://example.test/image)`);
      await until(
        () =>
          images()[0]?.closest('a[href="https://example.test/image"]') &&
          tests.querySelector(".message-preview.expanded"),
      );
      check(!fold(), "linked images bypass folding and keep their link");

      draw(`${first}

${"Caption text. ".repeat(120)}`);
      await until(() => fold()?.textContent.includes("Show more"));
    } finally {
      render(null, tests);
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
