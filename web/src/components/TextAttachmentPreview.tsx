import { useEffect, useState } from "preact/hooks";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { documentSource, previewLimit } from "../api/media.ts";
import { errorMessage } from "../api/protocol.ts";
import {
  markdownNodes,
  type MarkdownNode,
} from "../features/conversation/markdown.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

export function TextAttachmentPreview({
  file,
  href,
  source,
  markdown,
  showSource,
}: {
  file: AttachmentShare;
  href: string;
  source: string;
  markdown: boolean;
  showSource: boolean;
}) {
  const [document, setDocument] = useState<{
    content?: { text: string; nodes?: MarkdownNode[] };
    error?: string;
  }>();
  useEffect(() => {
    if (file.size > previewLimit) return;
    const controller = new AbortController();
    documentSource(href, controller.signal, source)
      .then((text) => {
        if (controller.signal.aborted) return;
        if (!markdown && /\p{Cc}/u.test(text.replace(/[\t\n\r\f]/gu, "")))
          throw new Error("This file does not look like plain text.");
        setDocument({
          content: markdown ? { text, nodes: markdownNodes(text) } : { text },
        });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setDocument({ error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [href, source, file.size, markdown]);

  return document?.content ? (
    <article
      class="conversation-media-markdown"
      aria-label={file.filename}
      tabIndex={showSource || !markdown ? 0 : undefined}
    >
      {!document.content.nodes || showSource ? (
        <pre class="conversation-media-markdown-source">
          <code>{document.content.text}</code>
        </pre>
      ) : (
        <MarkdownContent
          nodes={document.content.nodes}
          mentions={[]}
          mentionAll={false}
        />
      )}
    </article>
  ) : (
    <div class="conversation-media-viewer-status" role="status">
      {file.size > previewLimit
        ? "Preview is limited to 1 MiB. Download this file instead."
        : (document?.error ?? `Loading ${file.filename}…`)}
    </div>
  );
}
