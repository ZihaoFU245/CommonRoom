import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { h, render } from "preact";
import { MediaCache } from "../../src/features/conversation/mediaCache.ts";
import { mediaStatusCache } from "../../src/features/conversation/mediaStatusCache.ts";
import { ManagedAttachment } from "../../src/components/ManagedAttachment.tsx";
import { CollapsibleMessage } from "../../src/components/CollapsibleMessage.tsx";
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
