import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
import { api } from "../api/client.ts";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { mediaDownloadUrl } from "../api/mediaFile.ts";
import { inlinePdf } from "../api/pdfPreview.ts";
import { errorMessage } from "../api/protocol.ts";
import { requestAbort } from "../api/requestAbort.ts";
import { serverBaseUrl } from "../api/server.ts";
import {
  directMediaRequired,
  ensureMediaCache,
  mediaCacheReady,
} from "../features/conversation/mediaController.ts";
import { useFileUrl } from "../hooks/useFileUrl.ts";
import { Avatar } from "./Avatar.tsx";
import { DisplayName } from "./DisplayName.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

const MarkdownAttachmentPreview = lazy(() =>
  import("./MarkdownAttachmentPreview.tsx").then((module) => ({
    default: module.MarkdownAttachmentPreview,
  })),
);

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function AttachmentTime({ sentAt }: { sentAt: number }) {
  const date = new Date(sentAt * 1000);
  return <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>;
}

function mediaHref(file: AttachmentShare): string {
  return new URL(`api/media/${file.media_id}/file`, serverBaseUrl()).href;
}

function isMarkdownAttachment(file: AttachmentShare): boolean {
  return (
    file.content_type === "text/markdown" ||
    /\.(?:md|markdown)$/iu.test(file.filename)
  );
}

export function DocumentPreview({
  file,
  onOpen,
}: {
  file: AttachmentShare;
  onOpen: (file: AttachmentShare) => void;
}) {
  const [error, setError] = useState("");
  const label = `Preview ${file.filename}`;
  const pdf =
    file.content_type === "application/pdf" || /\.pdf$/iu.test(file.filename);
  if (!pdf && !isMarkdownAttachment(file)) return null;
  const href = mediaHref(file);
  const preview = mediaDownloadUrl(href, document.baseURI, true);
  async function openPdf() {
    const tab = window.open("about:blank", "_blank");
    if (!tab) {
      setError("Allow pop-ups to open the PDF preview.");
      return;
    }
    tab.opener = null;
    const cancellation = requestAbort(60000);
    try {
      setError("");
      let url = preview;
      if (directMediaRequired()) {
        const link = await api.fileLink(href, cancellation.signal);
        const response = await inlinePdf(
          await fetch(link.url, {
            cache: "no-store",
            credentials: "omit",
            signal: cancellation.signal,
          }),
        );
        if (
          !response.ok ||
          response.headers.get("Content-Type") !== "application/pdf"
        )
          throw new Error("Unable to preview this PDF.");
        url = URL.createObjectURL(await response.blob());
        const blobUrl = url;
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      } else {
        await ensureMediaCache();
      }
      if (!tab.closed) tab.location.replace(url);
    } catch (cause) {
      tab.close();
      setError(errorMessage(cause));
    } finally {
      cancellation.dispose();
    }
  }
  return (
    <>
      {pdf && mediaCacheReady() ? (
        <a
          class="conversation-media-icon conversation-media-doc-preview"
          aria-label={label}
          href={preview}
          target="_blank"
          rel="noopener noreferrer"
        >
          <PickerIcon name="eye" />
        </a>
      ) : (
        <button
          class="conversation-media-icon conversation-media-doc-preview"
          type="button"
          aria-label={label}
          aria-haspopup={pdf ? undefined : "dialog"}
          onClick={() => {
            if (!pdf) onOpen(file);
            else
              openPdf().catch((cause: unknown) =>
                console.error("PDF preview failed", cause),
              );
          }}
        >
          <PickerIcon name="eye" />
        </button>
      )}
      {error && (
        <small class="conversation-media-download-error" role="status">
          {error}
        </small>
      )}
    </>
  );
}

export function AttachmentDownload({
  file,
  className,
}: {
  file: AttachmentShare;
  className?: string;
}) {
  const href = mediaHref(file);
  const label = `Download ${file.filename}`;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    try {
      let url;
      if (directMediaRequired()) {
        url = (await api.fileLink(href, controller.signal, true)).url;
      } else {
        await ensureMediaCache();
        url = mediaDownloadUrl(href, document.baseURI);
      }
      if (!controller.signal.aborted) window.location.assign(url);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      request.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return (
    <div class={className}>
      {mediaCacheReady() ? (
        <a
          class="conversation-media-icon"
          aria-label={label}
          href={mediaDownloadUrl(href, document.baseURI)}
          target="_blank"
          rel="noopener noreferrer"
        >
          <PickerIcon name="download" />
        </a>
      ) : (
        <button
          class="conversation-media-icon"
          type="button"
          aria-label={label}
          aria-busy={loading}
          onClick={() => {
            download().catch((cause: unknown) => {
              console.error("Shared media download failed", cause);
            });
          }}
        >
          <PickerIcon name="download" />
        </button>
      )}
      {error && (
        <small class="conversation-media-download-error" role="status">
          {error}
        </small>
      )}
    </div>
  );
}

export function MediaThumbnail({
  file,
  onOpen,
  wall = false,
}: {
  file: AttachmentShare;
  onOpen: (file: AttachmentShare) => void;
  wall?: boolean;
}) {
  const image = file.content_type.startsWith("image/");
  const thumbnail = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = thumbnail.current;
    if (!image || !element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      setVisible(true);
      observer.disconnect();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [image]);
  const media = useFileUrl(image && visible ? mediaHref(file) : undefined, {
    // A direct HTTP SVG keeps storage's attachment-only navigation behavior.
    image: file.content_type !== "image/svg+xml",
  });
  const [failed, setFailed] = useState<string>();
  const [ratio, setRatio] = useState(1);
  useLayoutEffect(() => {
    const element = thumbnail.current;
    if (!wall || !element) return;
    const item = element.parentElement;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      // Round up to the wall's 8px tracks and reserve a gutter below the tile.
      const height = entry.borderBoxSize[0]?.blockSize ?? element.offsetHeight;
      item?.style.setProperty(
        "--media-wall-rows",
        String(Math.ceil((height + 6) / 8)),
      );
    });
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [wall]);
  return (
    <button
      class="conversation-media-thumbnail"
      ref={thumbnail}
      style={{ "--media-ratio": ratio }}
      type="button"
      aria-label={`Open ${file.filename}`}
      aria-haspopup="dialog"
      title={file.filename}
      onClick={() => onOpen(file)}
    >
      {media.url && failed !== media.url ? (
        <img
          src={media.url}
          alt=""
          loading="lazy"
          decoding="async"
          {...(media.crossOrigin ? { crossOrigin: media.crossOrigin } : {})}
          referrerPolicy="no-referrer"
          onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
            if (naturalWidth && naturalHeight)
              setRatio(naturalWidth / naturalHeight);
          }}
          onError={() => setFailed(media.url)}
        />
      ) : (
        <>
          <PickerIcon
            name={
              image
                ? "image"
                : file.content_type.startsWith("video/")
                  ? "video"
                  : "audio"
            }
          />
          <span>{file.filename}</span>
        </>
      )}
    </button>
  );
}

export function ConversationMediaViewer({
  file,
  avatar,
  onClose,
  onJump,
}: {
  file: AttachmentShare;
  avatar: string | undefined;
  onClose: () => void;
  onJump: (sequence: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const image = file.content_type.startsWith("image/");
  const video = file.content_type.startsWith("video/");
  const markdown =
    isMarkdownAttachment(file) &&
    !image &&
    !video &&
    !file.content_type.startsWith("audio/");
  const href = mediaHref(file);
  const source = useFileUrl(href, {
    image: image && file.content_type !== "image/svg+xml",
  });
  const [failed, setFailed] = useState(false);
  const fail = () => setFailed(true);
  const loading = (
    <div class="conversation-media-viewer-status">Loading {file.filename}…</div>
  );
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  return (
    <dialog
      class="conversation-media-viewer"
      ref={dialog}
      {...{ closedby: "any" }}
      aria-label={file.filename}
      onClose={onClose}
      onClick={(event) => {
        const element = event.currentTarget;
        if (
          "closedBy" in HTMLDialogElement.prototype ||
          event.target !== element
        )
          return;
        const box = element.getBoundingClientRect();
        if (
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom
        )
          element.close();
      }}
    >
      <header class="conversation-media-viewer-bar">
        <div class="conversation-media-sender">
          <div class="conversation-media-sender-avatar" aria-hidden="true">
            <span>{Array.from(file.sender)[0]?.toUpperCase()}</span>
            <Avatar name={file.sender} url={avatar} />
          </div>
          <div class="conversation-media-sender-details">
            <strong>
              <DisplayName name={file.sender} />
            </strong>
            <AttachmentTime sentAt={file.sent_at} />
          </div>
        </div>
        <div class="conversation-media-viewer-actions">
          <button
            class="conversation-media-icon"
            type="button"
            aria-label="Go to message"
            onClick={() => {
              dialog.current?.close();
              onJump(file.message_sequence);
            }}
          >
            <PickerIcon name="message" />
          </button>
          <AttachmentDownload file={file} />
          <form method="dialog">
            <button
              class="conversation-media-icon"
              type="submit"
              aria-label="Close media preview"
            >
              <PickerIcon name="close" />
            </button>
          </form>
        </div>
      </header>
      {source.error || failed ? (
        <div class="conversation-media-viewer-status" role="status">
          <span>{source.error || "This file could not be previewed."}</span>
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              source.retry();
            }}
          >
            Retry
          </button>
        </div>
      ) : markdown ? (
        <Suspense fallback={loading}>
          {source.url ? (
            <MarkdownAttachmentPreview
              key={source.url}
              file={file}
              href={href}
              source={source.url}
            />
          ) : (
            loading
          )}
        </Suspense>
      ) : source.url ? (
        image ? (
          <img
            key={source.url}
            class="conversation-media-viewer-content"
            src={source.url}
            {...(source.crossOrigin ? { crossOrigin: source.crossOrigin } : {})}
            referrerPolicy="no-referrer"
            alt={file.filename}
            onError={fail}
          />
        ) : video ? (
          <video
            key={source.url}
            class="conversation-media-viewer-content"
            src={source.url}
            controls
            playsInline
            preload="metadata"
            aria-label={file.filename}
            onError={fail}
          />
        ) : (
          <audio
            key={source.url}
            class="conversation-media-viewer-content"
            src={source.url}
            controls
            preload="metadata"
            aria-label={file.filename}
            onError={fail}
          />
        )
      ) : (
        loading
      )}
    </dialog>
  );
}
