import { mediaResolution } from "../../tests/helpers/mediaResolve.js";
import { h, render } from "preact";
import { LibraryPicker } from "../../src/components/LibraryPicker.tsx";
import { Composer } from "../../src/components/Composer.tsx";
import { useMediaUploads } from "../../src/hooks/useMediaUploads.ts";
import { httpImageCache } from "../../src/features/conversation/httpImageCache.ts";
import { api } from "../../src/api/client.ts";
import { serverBaseUrl } from "../../src/api/server.ts";
import { test, tests, until, check, sleep } from "./harness.mjs";
import {
  id,
  sticker,
  page,
  PickerComposer,
  click,
  manage,
} from "./library-fixtures.mjs";

export async function libraryUploadsRegressions() {
  await test("composer upload and sticker controls stay at the bottom as the textarea resizes", async () => {
    const draw = (height) =>
      render(
        h(
          "div",
          { style: { position: "fixed", inset: "auto 0 0" } },
          h(PickerComposer, {
            height,
            mediaUpload: { enabled: true, maxSize: 1024 },
          }),
        ),
        tests,
      );
    draw(40);
    const textarea = tests.querySelector("textarea");
    const buttons = [
      ...tests.querySelectorAll(".composer-input > .attach-button"),
    ];
    check(buttons.length === 2, "both attachment controls are rendered");
    const position = (button) => button.getBoundingClientRect();
    const initial = buttons.map(position);
    const composer = tests.querySelector(".composer-input");
    const style = getComputedStyle(composer);
    const inset =
      parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom);
    for (const height of [40, 120, 40]) {
      draw(height);
      await until(
        () => Math.abs(textarea.getBoundingClientRect().height - height) < 1,
      );
      for (const [index, button] of buttons.entries()) {
        const rect = position(button);
        check(
          Math.abs(rect.left - initial[index].left) < 1 &&
            Math.abs(rect.top - initial[index].top) < 1 &&
            Math.abs(
              composer.getBoundingClientRect().bottom - rect.bottom - inset,
            ) < 1,
          `attachment control ${index + 1} stays at the bottom at ${height}px`,
        );
      }
    }
  });

  await test("media library static uploads resize before allocation and preserve chat originals", async () => {
    const original = window.XMLHttpRequest;
    const source = document.createElement("canvas");
    source.width = 3840;
    source.height = 2160;
    const context = source.getContext("2d");
    context.fillStyle = "#16a085";
    context.fillRect(0, 0, source.width, source.height);
    const blob = await new Promise((resolve) =>
      source.toBlob(resolve, "image/png"),
    );
    const file = new File([blob], "wide.png", { type: "image/png" });
    let uploads;
    let reservation;
    let transferred;
    api.mediaConfig = async () => ({ enabled: true, max_size: 1000000 });
    api.allocateMedia = async (
      conversation,
      filename,
      size,
      _signal,
      hints,
    ) => {
      reservation = { conversation, filename, size, hints };
      return {
        media_id: id,
        upload: {
          method: "PUT",
          url: "https://storage.test/upload",
          headers: { "Content-Type": "application/octet-stream" },
          expires_in: 300,
        },
      };
    };
    api.completeMedia = async () => ({
      media_id: id,
      path: new URL(`api/media/${id}/file`, serverBaseUrl()).pathname,
      filename: reservation.filename,
      size: reservation.size,
      content_type: reservation.hints["content-type"],
    });
    window.XMLHttpRequest = class {
      upload = {};
      open() {}
      setRequestHeader() {}
      send(value) {
        transferred = value;
        this.status = 200;
        queueMicrotask(() => this.onload());
      }
    };
    function Upload({ conversation }) {
      uploads = useMediaUploads(conversation);
      return null;
    }
    let url;
    try {
      render(h(Upload, { conversation: "@library" }), tests);
      await until(() => uploads?.enabled);
      const cancelled = uploads.start(file);
      uploads.cancel();
      await cancelled;
      check(
        !reservation && !transferred,
        "cancelling preparation never allocates or uploads",
      );
      await uploads.start(file);
      check(!uploads.error, `library upload succeeds: ${uploads.error}`);
      check(
        reservation.size === transferred.size &&
          reservation.hints["content-type"] === transferred.type,
        "allocation and content hints describe the actual encoded upload",
      );
      check(
        reservation.conversation === "@library" &&
          /\.(webp|jpg)$/u.test(reservation.filename),
        "opaque library image uses WebP or the JPEG encoder fallback",
      );
      url = URL.createObjectURL(transferred);
      const image = new Image();
      image.src = url;
      await image.decode();
      check(
        image.naturalWidth === 1920 && image.naturalHeight === 1080,
        "real encoded bytes preserve 1080p dimensions and aspect ratio",
      );
      uploads.published(id);
      render(h(Upload, { conversation: "room" }), tests);
      await until(() => !uploads.attachment);
      await uploads.start(file);
      check(
        transferred === file &&
          reservation.filename === file.name &&
          reservation.size === file.size,
        "ordinary chat uploads keep the exact original File",
      );
      uploads.published(id);
    } finally {
      if (url) URL.revokeObjectURL(url);
      render(null, tests);
      window.XMLHttpRequest = original;
    }
  });

  await test("media library transparent images retain alpha after real encoding", async () => {
    const { resizeLibraryImage } =
      await import("../../src/features/conversation/resizeLibraryImage.ts");
    const canvas = document.createElement("canvas");
    canvas.width = 1024;
    canvas.height = 2048;
    const context = canvas.getContext("2d");
    context.fillStyle = "rgba(20, 80, 160, 0.5)";
    context.fillRect(256, 512, 512, 1024);
    const source = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    const result = await resizeLibraryImage(
      new File([source], "transparent.png", { type: "image/png" }),
      new AbortController().signal,
    );
    check(
      ["image/webp", "image/png"].includes(result.type),
      "transparency never falls back to JPEG",
    );
    const url = URL.createObjectURL(result);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      check(
        image.naturalWidth === 960 && image.naturalHeight === 1920,
        "portrait resize keeps the full image",
      );
      canvas.width = 960;
      canvas.height = 1920;
      context.drawImage(image, 0, 0);
      check(
        context.getImageData(0, 0, 1, 1).data[3] === 0 &&
          Math.abs(context.getImageData(480, 960, 1, 1).data[3] - 128) <= 1,
        "transparent and semitransparent pixels survive encoding",
      );
    } finally {
      URL.revokeObjectURL(url);
    }
  });

  for (const scenario of ["first page", "later page", "remove before paging"])
    await test(`media library upload completes on ${scenario} without sending a message`, async () => {
      const original = window.XMLHttpRequest;
      let completed = false;
      let finishUpload;
      let allocations = 0;
      let abandoned = 0;
      api.mediaConfig = async () => ({ enabled: true, max_size: 10000 });
      const paginated = scenario !== "first page";
      const firstPage = Array.from({ length: 50 }, (_, index) => ({
        ...sticker,
        media_id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
        filename: `old-${index}.png`,
      }));
      api.library = async (view, after) =>
        view === "recent"
          ? page([])
          : paginated && !after
            ? { ...page(firstPage), next_cursor: "50" }
            : page(completed ? [sticker] : []);
      api.allocateMedia = async (conversation, filename, size) => {
        check(
          conversation === "@library" && filename === "wave.gif" && size === 6,
          "upload reserves a personal library asset",
        );
        allocations++;
        return {
          media_id: id,
          upload: {
            method: "PUT",
            url: "https://storage.test/upload",
            headers: { "Content-Type": "application/octet-stream" },
            expires_in: 300,
          },
        };
      };
      api.completeMedia = async () => {
        completed = true;
        return { ...sticker, path: `/api/media/${id}/file` };
      };
      api.abandonMedia = async () => {
        abandoned++;
        return { ok: true };
      };
      window.XMLHttpRequest = class {
        upload = {};
        open() {}
        setRequestHeader() {}
        send() {
          check(
            this.withCredentials === false,
            "storage receives no chat credentials",
          );
          finishUpload = () => {
            this.status = 200;
            this.onload();
          };
        }
      };
      let closed = false;
      let selected;
      try {
        render(
          h(LibraryPicker, {
            account: `upload-${scenario}`,
            canSelect: true,
            select(media) {
              selected = media;
            },
            close() {
              closed = true;
            },
          }),
          tests,
        );
        await manage();
        check(
          tests.querySelector('[aria-label="Collections"] .library-grid')
            .children.length === (paginated ? 51 : 1) &&
            tests
              .querySelector('[aria-label="Collections"] .library-grid')
              .lastElementChild.classList.contains("library-upload-tile"),
          "the current page ends with its upload tile",
        );
        await until(() => !tests.querySelector('[aria-label="Recent"]'));
        check(
          !tests.querySelector('[aria-label="Acquired by you"]'),
          "empty Recent is hidden and the owned section is absent",
        );
        const tile = tests
          .querySelector(".library-add-sticker")
          .getBoundingClientRect();
        check(
          Math.abs(tile.width - tile.height) < 1,
          "the upload tile is square",
        );
        await until(
          () =>
            tests.querySelector('input[type="file"]') &&
            !tests.querySelector('input[type="file"]').disabled,
        );
        const transfer = new DataTransfer();
        transfer.items.add(
          new File(["GIF89a"], "wave.gif", { type: "image/gif" }),
        );
        const input = tests.querySelector('input[type="file"]');
        input.files = transfer.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await until(
          () =>
            finishUpload && tests.querySelector(".library-pending-upload img"),
        );
        check(
          tests.querySelector(".library-upload-progress circle") &&
            !tests.textContent.includes("Uploading") &&
            !tests.textContent.includes("Preparing upload"),
          "pending upload shows a preview and circular indicator without text hints",
        );
        const pendingTile = tests.querySelector(".library-pending-upload");
        const addTile = tests.querySelector(".library-upload-tile");
        finishUpload();
        await until(
          () =>
            tests.querySelector(`[aria-label="Use ${sticker.filename}"]`) &&
            !tests.querySelector(".library-pending-upload"),
        );
        check(
          tests
            .querySelector(
              '[aria-label="Collections"] [aria-label="Use wave.gif"]',
            )
            .closest("li") === pendingTile &&
            tests.querySelector(".library-upload-tile") === addTile,
          "completion preserves the pending preview tile and Add DOM identity",
        );
        check(
          allocations === 1 && completed && !closed && !selected,
          "verified upload appears in the open picker",
        );
        check(
          tests.querySelector(
            '[aria-label="Collections"] [aria-label="Use wave.gif"]',
          ) && !tests.querySelector('[aria-label="Acquired by you"]'),
          "completion appears in Collections without an owned duplicate",
        );
        check(
          !tests.querySelector(".library-upload-progress") &&
            !tests.querySelector('[aria-label="Use wave.gif"]').disabled,
          "completed uploads are usable immediately without a spinner or cancel-upload control",
        );
        if (scenario === "remove before paging") {
          const actions = [];
          api.libraryChange = async (_id, action) => {
            actions.push(action);
            return { ok: true };
          };
          tests.querySelector(".library-edit").click();
          await until(
            () =>
              !tests
                .querySelector('[aria-label="Remove wave.gif"]')
                .closest(".library-sticker-actions").inert,
          );
          click("Remove wave.gif");
          await until(() =>
            tests.querySelector(".library-confirmation-remove"),
          );
          tests.querySelector(".library-confirmation-remove").click();
          await until(
            () =>
              !tests.querySelector('.library-grid [aria-label="Use wave.gif"]'),
          );
          check(
            actions.join(",") === "release_and_remove",
            "completed off-page uploads can be removed normally",
          );
          await until(() =>
            document.activeElement?.matches(
              ".library-edit, .library-preview:not(:disabled)",
            ),
          );
          check(
            document.activeElement?.isConnected,
            "successful deletion returns focus to a remaining tile or Edit",
          );
        } else if (paginated) {
          [...tests.querySelectorAll('[aria-label="Collections"] button')]
            .find((button) => button.textContent === "Next page")
            .click();
          await until(
            () =>
              tests.querySelectorAll(
                '.library-grid [aria-label="Use wave.gif"]',
              ).length === 1 && !tests.textContent.includes("Next page"),
          );
          check(
            tests.querySelector(".library-upload-tile") === addTile,
            "paging to the canonical entry keeps Add and deduplicates the completed upload",
          );
          click("Use wave.gif");
          await until(() => selected);
          check(
            selected.media_id === id,
            "the completed upload selects its verified media ID",
          );
        }
        render(null, tests);
        await sleep(10);
        check(
          abandoned === 0,
          "closing the picker preserves completed ownership",
        );
      } finally {
        window.XMLHttpRequest = original;
      }
    });

  await test("media library composer preview matches uploaded image preview", async () => {
    const originalFetch = window.fetch;
    const serviceWorker = Object.getOwnPropertyDescriptor(
      navigator,
      "serviceWorker",
    );
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    const bytes = Uint8Array.from(
      atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
      (char) => char.charCodeAt(0),
    );
    const local = URL.createObjectURL(new Blob([bytes], { type: "image/gif" }));
    const media = {
      ...sticker,
      size: bytes.length,
      path: new URL(`api/media/${id}/file`, serverBaseUrl()).pathname,
    };
    let allocations = 0;
    window.fetch = async (address, options) =>
      String(address).endsWith("/api/media/resolve")
        ? mediaResolution(address, options, {
            content_type: "image/gif",
            filename: media.filename,
            size: bytes.length,
          })
        : new Response(bytes, {
            headers: {
              "Content-Type": "image/gif",
              "Content-Length": String(bytes.length),
            },
          });
    httpImageCache.invalidate();
    const input = { current: null };
    const draw = (preview) =>
      render(
        h(Composer, {
          mediaUpload: {
            enabled: true,
            maxSize: 10000,
            busy: false,
            status: "",
            error: "",
            attachment: { media, preview },
            start: async () => {
              allocations++;
            },
            cancel() {},
            retry: undefined,
          },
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
        }),
        tests,
      );
    try {
      draw(local);
      await until(
        () => tests.querySelector(".composer-attachment img")?.naturalWidth > 0,
      );
      const uploaded = tests
        .querySelector(".composer-attachment img")
        .getBoundingClientRect();
      check(
        tests.querySelector(".composer-attachment img").src === local,
        "uploads retain their local preview",
      );
      draw(null);
      await until(() => {
        const preview = tests.querySelector(".composer-attachment img");
        return (
          preview?.naturalWidth > 0 &&
          preview.src !== local &&
          !preview.src.includes("attachment-expired")
        );
      });
      const selected = tests.querySelector(".composer-attachment img");
      const bounds = selected.getBoundingClientRect();
      check(
        bounds.width === uploaded.width && bounds.height === uploaded.height,
        "library images use the same preview dimensions as uploaded images",
      );
      check(
        selected.alt === media.filename && allocations === 0,
        "previewing library media keeps the filename and never uploads again",
      );
    } finally {
      render(null, tests);
      URL.revokeObjectURL(local);
      httpImageCache.invalidate();
      window.fetch = originalFetch;
      if (serviceWorker)
        Object.defineProperty(navigator, "serviceWorker", serviceWorker);
      else delete navigator.serviceWorker;
    }
  });
}
