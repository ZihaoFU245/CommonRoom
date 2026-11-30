import { useEffect, useId, useRef, useState } from "preact/hooks";
import fileInfoIcon from "../assets/file-info-alt-svgrepo-com.svg";
import { api, ApiError } from "../api/client.ts";
import {
  attachmentPages,
  rememberAttachmentPage,
  type AttachmentListKind,
  type AttachmentPage,
  type AttachmentShare,
} from "../api/attachmentShares.ts";
import { errorMessage } from "../api/protocol.ts";
import {
  messageDate,
  type MessageDate,
} from "../features/conversation/messages.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { useEvent } from "../hooks/useEvent.ts";
import {
  AttachmentDownload,
  AttachmentTime,
  DocumentPreview,
  MediaThumbnail,
} from "./ConversationMediaViewer.tsx";

export function useAttachmentFeed(
  view: string,
  cacheKey: string,
  kind: AttachmentListKind,
  enabled: boolean,
) {
  const key = JSON.stringify([cacheKey, kind]);
  const [loaded, setLoaded] = useState<{
    key: string;
    page?: AttachmentPage;
  }>();
  const page = loaded?.key === key ? loaded.page : attachmentPages.get(key);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController>();

  const request = useEvent(async (cursor: string | null) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError("");
    try {
      let result;
      try {
        result = await api.attachmentShares(view, cursor, signal, kind);
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.status === 409)) throw cause;
        result = await api.attachmentShares(view, cursor, signal, kind);
      }
      if (signal.aborted) return;
      if (cursor) {
        if (result.next_cursor === cursor)
          throw new Error("Media page did not advance.");
        setLoaded({
          key,
          page: {
            items: [...(page?.items ?? []), ...result.items],
            next_cursor: result.next_cursor,
          },
        });
      } else {
        rememberAttachmentPage(key, result);
        setLoaded({ key, page: result });
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
        attachmentPages.delete(key);
        setLoaded({ key });
      }
      setError(errorMessage(cause));
    } finally {
      if (!signal.aborted) {
        active.current = undefined;
        setLoading(false);
      }
    }
  });
  function load(cursor: string | null = null) {
    request(cursor).catch((cause: unknown) => {
      console.error("Shared media request failed", cause);
    });
  }
  const refresh = useEvent(load);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [key, view, enabled, refresh]);
  return { page, loading, error, load };
}

type Feed = ReturnType<typeof useAttachmentFeed>;

function fileKey(file: AttachmentShare): string {
  return `${file.message_sequence}:${file.media_id}`;
}

const fileUnits = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
});

function fileSize(bytes: number): string {
  if (bytes < 1000) return "<1 KB";
  return bytes >= 1_000_000
    ? `${fileUnits.format(bytes / 1_000_000)} MB`
    : `${fileUnits.format(bytes / 1000)} KB`;
}

function DocumentName({ filename }: { filename: string }) {
  const [, stem = filename, extension] =
    /^(.+)(\.[a-z0-9]{1,16})$/iu.exec(filename) ?? [];
  return (
    <strong class="conversation-media-filename" title={filename}>
      <span>{stem}</span>
      {extension && <span>{extension}</span>}
    </strong>
  );
}

export function RecentMedia({
  feed,
  onOpen,
}: {
  feed: Feed;
  onOpen: (file: AttachmentShare) => void;
}) {
  const files = feed.page?.items.slice(0, 5);
  if (!files?.length) return null;
  return (
    <ul class="conversation-media-strip" role="list" aria-label="Recent media">
      {files.map((file) => (
        <li key={fileKey(file)}>
          <MediaThumbnail file={file} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

const tabs = [
  { kind: "media", label: "Media" },
  { kind: "docs", label: "Docs" },
] as const;

function MediaDays({
  files,
  onOpen,
}: {
  files: AttachmentShare[];
  onOpen: (file: AttachmentShare) => void;
}) {
  const days = new Map<
    string,
    { date: MessageDate; files: AttachmentShare[] }
  >();
  for (const file of files) {
    const date = messageDate(file.sent_at);
    const day = days.get(date.key);
    if (day) day.files.push(file);
    else days.set(date.key, { date, files: [file] });
  }
  return (
    <div class="conversation-media-days">
      {[...days.values()].map(({ date, files }) => (
        <section key={date.key} class="conversation-media-day">
          <h2>{date.label}</h2>
          <ol
            class="conversation-media-grid"
            role="list"
            aria-label={`Shared media for ${date.label}`}
          >
            {files.map((file) => (
              <li key={fileKey(file)}>
                <MediaThumbnail file={file} onOpen={onOpen} wall />
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

function MediaPanel({
  kind,
  feed,
  onOpen,
}: {
  kind: AttachmentListKind;
  feed: Feed;
  onOpen: (file: AttachmentShare) => void;
}) {
  const files = feed.page?.items ?? [];
  return (
    <>
      {files.length > 0 &&
        (kind === "media" ? (
          <MediaDays files={files} onOpen={onOpen} />
        ) : (
          <ol
            class="conversation-media-files"
            role="list"
            aria-label="Shared documents"
          >
            {files.map((file) => (
              <li key={fileKey(file)} class="conversation-media-file">
                <span
                  class="conversation-media-file-type"
                  aria-hidden="true"
                  style={{ maskImage: `url("${fileInfoIcon}")` }}
                />
                <div class="conversation-media-document">
                  <DocumentName filename={file.filename} />
                  <div class="conversation-media-meta">
                    <span>{fileSize(file.size)}</span>
                    <AttachmentTime sentAt={file.sent_at} />
                  </div>
                </div>
                <div class="conversation-media-document-actions">
                  <DocumentPreview file={file} onOpen={onOpen} />
                  <AttachmentDownload
                    file={file}
                    className="conversation-media-doc-download"
                  />
                </div>
              </li>
            ))}
          </ol>
        ))}
      {feed.loading && !files.length && (
        <p>Loading {kind === "media" ? "media" : "docs"}…</p>
      )}
      {!feed.loading && !feed.error && feed.page && !files.length && (
        <p>{kind === "media" ? "No shared media." : "No shared docs."}</p>
      )}
      {feed.error && (
        <p role="status">
          {feed.error}{" "}
          <button type="button" onClick={() => feed.load()}>
            Refresh list
          </button>
        </p>
      )}
      {!!feed.page?.next_cursor && (
        <button
          class="conversation-media-more"
          type="button"
          aria-disabled={feed.loading}
          onClick={() => {
            if (!feed.loading && feed.page?.next_cursor)
              feed.load(feed.page.next_cursor);
          }}
        >
          {feed.loading ? "Loading…" : "Load older files"}
        </button>
      )}
    </>
  );
}

export function ConversationMedia({
  view,
  cacheKey,
  media,
  onOpen,
}: {
  view: string;
  cacheKey: string;
  media: Feed;
  onOpen: (file: AttachmentShare) => void;
}) {
  const [active, setActive] = useState<AttachmentListKind>("media");
  const docs = useAttachmentFeed(view, cacheKey, "docs", active === "docs");
  const id = useId();
  const tablist = useRef<HTMLDivElement>(null);
  const focusGroup = "focusGroup" in HTMLElement.prototype;

  return (
    <div class="conversation-media">
      <div
        class="conversation-media-tabs"
        role="tablist"
        aria-label="Attachment type"
        ref={tablist}
        {...(focusGroup ? { focusgroup: "tablist nomemory" } : {})}
        onKeyDown={(event) => {
          if (focusGroup) return;
          const current = tabs.findIndex(
            ({ kind }) =>
              event.target instanceof Element &&
              event.target.id === `${id}-${kind}`,
          );
          if (current < 0) return;
          let next;
          switch (event.key) {
            case "Home":
              next = 0;
              break;
            case "End":
              next = tabs.length - 1;
              break;
            case "ArrowLeft":
            case "ArrowRight":
              next = 1 - current;
              break;
            default:
              return;
          }
          event.preventDefault();
          focusControl(
            tablist.current?.querySelectorAll<HTMLButtonElement>(
              '[role="tab"]',
            )[next],
          );
        }}
      >
        {tabs.map(({ kind, label }) => (
          <button
            key={kind}
            type="button"
            role="tab"
            id={`${id}-${kind}`}
            aria-selected={active === kind}
            tabIndex={focusGroup || active === kind ? 0 : -1}
            {...(focusGroup && active === kind ? { focusgroupstart: "" } : {})}
            onClick={() => setActive(kind)}
          >
            {label}
          </button>
        ))}
      </div>
      {tabs.map(({ kind }) => (
        <div
          key={kind}
          role="tabpanel"
          aria-labelledby={`${id}-${kind}`}
          tabIndex={active === kind ? 0 : undefined}
          hidden={active !== kind}
        >
          {active === kind && (
            <MediaPanel
              kind={kind}
              feed={kind === "media" ? media : docs}
              onOpen={onOpen}
            />
          )}
        </div>
      ))}
    </div>
  );
}
