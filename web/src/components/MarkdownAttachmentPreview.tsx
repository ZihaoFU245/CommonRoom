import { useEffect, useState } from "preact/hooks";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { documentSource, previewLimit } from "../api/media.ts";
import { errorMessage } from "../api/protocol.ts";
import {
  markdownNodes,
  type MarkdownNode,
} from "../features/conversation/markdown.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

export function MarkdownAttachmentPreview({
  file,
  href,
  source,
}: {
  file: AttachmentShare;
  href: string;
  source: string;
}) {
  const [document, setDocument] = useState<{
    nodes?: MarkdownNode[];
    error?: string;
  }>();
  useEffect(() => {
    if (file.size > previewLimit) return;
    const controller = new AbortController();
    documentSource(href, controller.signal, source)
      .then((text) => {
        if (!controller.signal.aborted)
          setDocument({ nodes: markdownNodes(text) });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setDocument({ error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [href, source, file.size]);

  return document?.nodes ? (
    <article class="conversation-media-markdown" aria-label={file.filename}>
      <MarkdownContent
        nodes={document.nodes}
        mentions={[]}
        mentionAll={false}
      />
    </article>
  ) : (
    <div class="conversation-media-viewer-status" role="status">
      {file.size > previewLimit
        ? "Preview is limited to 1 MiB. Download this file instead."
        : (document?.error ?? `Loading ${file.filename}…`)}
    </div>
  );
}
