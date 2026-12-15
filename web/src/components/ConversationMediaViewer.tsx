import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
import type { ComponentChildren } from "preact";
import switchIcon from "../assets/switch-svgrepo-com.svg";
import { inlinePdf } from "../api/pdfPreview.ts";
import { requestAbort } from "../api/requestAbort.ts";
import { api } from "../api/client.ts";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { mediaDownloadUrl } from "../api/mediaFile.ts";
import { errorMessage } from "../api/protocol.ts";
import { serverBaseUrl } from "../api/server.ts";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import {
  directMediaRequired,
  ensureMediaCache,
  mediaCacheReady,
} from "../features/conversation/mediaController.ts";
import { useFileUrl } from "../hooks/useFileUrl.ts";
import { Avatar } from "./Avatar.tsx";
import { DisplayName } from "./DisplayName.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

const PdfAttachmentPreview = lazy(() =>
  import("./PdfAttachmentPreview.tsx").catch(() => ({
    default: () => (
      <div class="conversation-media-viewer-status" role="status">
        PDF viewer unavailable. Reconnect and reload to retry.
      </div>
    ),
  })),
);

const TextAttachmentPreview = lazy(() =>
  import("./TextAttachmentPreview.tsx").then((module) => ({
    default: module.TextAttachmentPreview,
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

type PreviewFile = Pick<
  AttachmentShare,
  "media_id" | "filename" | "content_type" | "size"
>;

function mediaHref(file: Pick<PreviewFile, "media_id">): string {
  return new URL(`api/media/${file.media_id}/file`, serverBaseUrl()).href;
}

function isMarkdownAttachment(file: PreviewFile): boolean {
  return (
    file.content_type === "text/markdown" ||
    /\.(?:md|markdown)$/iu.test(file.filename)
  );
}

function isPlainTextAttachment(file: PreviewFile): boolean {
  const type = file.content_type.toLowerCase();
  return (
    type.startsWith("text/") ||
    /^application\/(?:json|xml|javascript|toml|yaml|x-yaml|[\w.+-]+\+(?:json|xml))$/u.test(
      type,
    ) ||
    (type === "application/octet-stream" &&
      (/\.(?:txt|text|log|sh|bash|zsh|fish|ps1|bat|cmd|rs|ts|tsx|js|jsx|mjs|cjs|py|rb|php|go|java|kt|c|h|cc|cpp|hpp|cs|swift|lua|pl|r|html|htm|css|scss|json|jsonl|xml|csv|tsv|toml|yaml|yml|ini|cfg|conf|properties|sql|diff|patch|vue|svelte|srt|vtt)$/iu.test(
        file.filename,
      ) ||
        /^(?:dockerfile|makefile|readme|license|copying|\.env(?:\.[^.]+)?|\.gitignore|\.editorconfig)$/iu.test(
          file.filename,
        )))
  );
}

function isPdfAttachment(file: PreviewFile) {
  return (
    file.content_type === "application/pdf" ||
    (file.content_type !== "text/html" && /\.pdf$/iu.test(file.filename))
  );
}

export function isPreviewableDocument(file: PreviewFile) {
  return (
    isPdfAttachment(file) ||
    isMarkdownAttachment(file) ||
    isPlainTextAttachment(file)
  );
}

export function DocumentPreview<T extends PreviewFile>({
  file,
  onOpen,
  buttonClass,
}: {
  file: T;
  onOpen: (file: T) => void;
  buttonClass?: string;
}) {
  if (!isPreviewableDocument(file)) return null;
  return (
    <button
      class={
        buttonClass ?? "conversation-media-icon conversation-media-doc-preview"
      }
      type="button"
      aria-label={`Preview ${file.filename}`}
      aria-haspopup="dialog"
      onClick={() => onOpen(file)}
    >
      {buttonClass ? "Preview" : <PickerIcon name="eye" />}
    </button>
  );
}

export function AttachmentDownload({
  file,
  className,
}: {
  file: Pick<PreviewFile, "media_id" | "filename">;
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

function ViewerHint({
  label,
  children,
}: {
  label: string;
  children: ComponentChildren;
}) {
  return (
    <div class="conversation-media-hint">
      {children}
      <span class="conversation-media-hint-label" aria-hidden="true">
        {label}
      </span>
    </div>
  );
}

function OpenPdfInBrowser({ href }: { href: string }) {
  const [error, setError] = useState("");
  const label = "Open PDF in new tab";
  const icon = <span class="reply-icon" aria-hidden="true" />;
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
    <ViewerHint label={label}>
      {mediaCacheReady() ? (
        <a
          class="conversation-media-icon"
          aria-label={label}
          href={preview}
          target="_blank"
          rel="noopener noreferrer"
        >
          {icon}
        </a>
      ) : (
        <button
          class="conversation-media-icon"
          type="button"
          aria-label={label}
          onClick={() => {
            openPdf().catch((cause: unknown) => setError(errorMessage(cause)));
          }}
        >
          {icon}
        </button>
      )}
      {error && (
        <small class="conversation-media-download-error" role="status">
          {error}
        </small>
      )}
    </ViewerHint>
  );
}

export function ConversationMediaViewer({
  file,
  avatar,
  allowHtml = false,
  onClose,
  onJump,
}: {
  file: AttachmentShare | PreviewFile;
  avatar?: string | undefined;
  allowHtml?: boolean;
  onClose: () => void;
  onJump?: (sequence: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const origin = "sender" in file ? file : undefined;
  const image = file.content_type.startsWith("image/");
  const video = file.content_type.startsWith("video/");
  const html = file.content_type === "text/html";
  const pdf = !image && !video && isPdfAttachment(file);
  const markdown =
    !pdf &&
    isMarkdownAttachment(file) &&
    !html &&
    !image &&
    !video &&
    !file.content_type.startsWith("audio/");
  const text = markdown || isPlainTextAttachment(file);
  const href = mediaHref(file);
  const source = useFileUrl(href, {
    image: image && file.content_type !== "image/svg+xml",
  });
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [loadedHtmlSource, setLoadedHtmlSource] = useState<string>();
  const [renderHtml, setRenderHtml] = useState(false);
  const canRenderHtml = html && allowHtml;
  const htmlReady =
    !!source.url && source.url === loadedHtmlSource && !source.error;
  const switchLabel = markdown ? "Markdown source" : "Render HTML";
  const [hintsDismissed, setHintsDismissed] = useState(false);
  const fail = () => setFailed(true);
  const loading = (
    <div class="conversation-media-viewer-status">Loading {file.filename}…</div>
  );
  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  useLayoutEffect(() => setRenderHtml(false), [canRenderHtml, source.url]);

  return (
    <dialog
      class="conversation-media-viewer"
      ref={dialog}
      {...lightDismissDialog()}
      aria-label={file.filename}
      data-hints-dismissed={hintsDismissed || undefined}
      onClose={onClose}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          !hintsDismissed &&
          event.currentTarget.querySelector(
            ".conversation-media-hint:is(:hover, :has(:focus-visible))",
          )
        ) {
          event.preventDefault();
          setHintsDismissed(true);
        }
      }}
    >
      <header class="conversation-media-viewer-bar">
        {origin ? (
          <div class="conversation-media-sender">
            <div class="conversation-media-sender-avatar" aria-hidden="true">
              <span>{Array.from(origin.sender)[0]?.toUpperCase()}</span>
              <Avatar name={origin.sender} url={avatar} />
            </div>
            <div class="conversation-media-sender-details">
              <strong>
                <DisplayName name={origin.sender} />
              </strong>
              <AttachmentTime sentAt={origin.sent_at} />
            </div>
          </div>
        ) : (
          <strong class="conversation-media-preview-filename">
            {file.filename}
          </strong>
        )}
        <div
          class="conversation-media-viewer-actions"
          onPointerOver={() => setHintsDismissed(false)}
          onFocusIn={() => setHintsDismissed(false)}
        >
          {origin && onJump && (
            <ViewerHint label="Go to message">
              <button
                class="conversation-media-icon"
                type="button"
                aria-label="Go to message"
                onClick={() => {
                  dialog.current?.close();
                  onJump(origin.message_sequence);
                }}
              >
                <PickerIcon name="message" />
              </button>
            </ViewerHint>
          )}
          {(markdown || canRenderHtml) && (
            <ViewerHint label={switchLabel}>
              <button
                class="conversation-media-icon"
                type="button"
                aria-label={switchLabel}
                aria-pressed={markdown ? showSource : renderHtml && htmlReady}
                disabled={html && !htmlReady}
                onClick={() => {
                  if (markdown) setShowSource((shown) => !shown);
                  else setRenderHtml((rendered) => !rendered);
                }}
              >
                <span
                  class="conversation-media-switch-icon"
                  aria-hidden="true"
                  style={{ maskImage: `url("${switchIcon}")` }}
                />
              </button>
            </ViewerHint>
          )}
          {pdf && <OpenPdfInBrowser href={href} />}
          <ViewerHint label="Download">
            <AttachmentDownload file={file} />
          </ViewerHint>
          <ViewerHint label="Close media preview">
            <form method="dialog">
              <button
                type="submit"
                class="conversation-media-icon info-mobile-close"
                aria-label="Close media preview"
              >
                <PickerIcon name="close" />
              </button>
            </form>
          </ViewerHint>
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
      ) : pdf ? (
        <Suspense fallback={loading}>
          {source.url ? (
            <PdfAttachmentPreview
              key={source.url}
              source={source.url}
              direct={!!source.crossOrigin}
              href={href}
              size={file.size}
              onFailure={setFailed}
            />
          ) : (
            loading
          )}
        </Suspense>
      ) : text ? (
        <Suspense fallback={loading}>
          {source.url ? (
            <TextAttachmentPreview
              key={source.url}
              file={file}
              href={href}
              source={source.url}
              markdown={markdown}
              renderHtml={canRenderHtml && htmlReady && renderHtml}
              onSourceReady={html ? setLoadedHtmlSource : undefined}
              showSource={showSource}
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
