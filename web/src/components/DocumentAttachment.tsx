import type { ComponentChildren } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import {
  hasAsciiAttachmentPrefix,
  previewLimit,
  type MediaInfo,
} from "../api/media.ts";
import { serverBaseUrl } from "../api/server.ts";
import { mediaStatusCache } from "../features/conversation/mediaStatusCache.ts";
import { useFileUrl } from "../hooks/useFileUrl.ts";
import {
  ConversationMediaViewer,
  DocumentPreview,
  isPreviewableDocument,
} from "./ConversationMediaViewer.tsx";
import { MediaDownload } from "./MediaDownload.tsx";

function AttachmentFilename({ filename }: { filename: string }) {
  const dot = filename.lastIndexOf(".");
  const extension =
    dot > 0 && dot < filename.length - 1 ? dot : filename.length;

  return (
    <span class="attachment-filename" title={filename}>
      <span dir="auto">{filename.slice(0, extension)}</span>
      {filename.slice(extension)}
    </span>
  );
}

export function DocumentAttachment({
  file,
  href,
  allowHtml,
  fallback,
}: {
  file: MediaInfo;
  href: string;
  allowHtml: boolean;
  fallback: ComponentChildren;
}) {
  const [preview, setPreview] = useState(false);
  const knownDocument = isPreviewableDocument(file);
  const probe =
    !knownDocument &&
    file.content_type === "application/octet-stream" &&
    file.size <= previewLimit;
  const cacheKey = serverBaseUrl() + file.media_id;
  const [checked, setChecked] = useState<{ key: string; ascii: boolean }>();
  const ascii = probe
    ? (mediaStatusCache.peekAscii(cacheKey) ??
      (checked?.key === cacheKey ? checked.ascii : undefined))
    : undefined;
  const source = useFileUrl(probe && ascii === undefined ? href : undefined);
  const url = source.url;
  useEffect(() => {
    if (!url) return;
    let mounted = true;
    mediaStatusCache
      .loadAscii(cacheKey, () => hasAsciiAttachmentPrefix(href, url))
      .then(
        (ascii) => {
          if (mounted) setChecked({ key: cacheKey, ascii });
        },
        () => {
          if (mounted) setChecked({ key: cacheKey, ascii: false });
        },
      );
    return () => {
      mounted = false;
    };
  }, [cacheKey, href, url]);
  const previewFile = ascii ? { ...file, content_type: "text/plain" } : file;
  const pending = probe && ascii === undefined && !source.error;

  return (
    <>
      {knownDocument || previewFile !== file ? (
        <span class="attachment-document">
          <span
            class="attachment-file-controls"
            role="group"
            aria-label={file.filename}
          >
            <AttachmentFilename filename={file.filename} />
            <span class="attachment-file-actions">
              <MediaDownload href={href} className="attachment-document-action">
                Download
              </MediaDownload>
              <DocumentPreview
                file={previewFile}
                onOpen={() => setPreview(true)}
                buttonClass="attachment-document-action primary"
              />
            </span>
          </span>
        </span>
      ) : pending ? (
        <span data-layout-pending="">{fallback}</span>
      ) : (
        fallback
      )}
      {preview &&
        createPortal(
          <ConversationMediaViewer
            file={previewFile}
            allowHtml={allowHtml}
            onClose={() => setPreview(false)}
          />,
          document.body,
        )}
    </>
  );
}
