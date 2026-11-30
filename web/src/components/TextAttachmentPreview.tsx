import { lazy, Suspense } from "preact/compat";
import { useEffect, useState } from "preact/hooks";
import type { AttachmentShare } from "../api/attachmentShares.ts";
import { documentSource, previewLimit } from "../api/media.ts";
import { errorMessage } from "../api/protocol.ts";
import {
  markdownNodes,
  type MarkdownNode,
} from "../features/conversation/markdown.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";

const HtmlPreview = lazy(() =>
  import("./HtmlMarkdownGate.tsx")
    .then((module) => ({ default: module.HtmlPreview }))
    .catch(() => ({
      default: () => (
        <p role="status">Unable to load HTML renderer. Reload to retry.</p>
      ),
    })),
);

export function TextAttachmentPreview({
  file,
  href,
  source,
  markdown,
  renderHtml,
  onSourceReady,
  showSource,
}: {
  file: Pick<AttachmentShare, "filename" | "size">;
  href: string;
  source: string;
  markdown: boolean;
  renderHtml: boolean;
  onSourceReady?: ((source: string) => void) | undefined;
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
        onSourceReady?.(source);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setDocument({ error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [href, source, file.size, markdown, onSourceReady]);

  if (!document?.content) {
    return (
      <div class="conversation-media-viewer-status" role="status">
        {file.size > previewLimit
          ? "Preview is limited to 1 MiB. Download this file instead."
          : (document?.error ?? `Loading ${file.filename}…`)}
      </div>
    );
  }
  const { text, nodes } = document.content;
  const sourceCode = (
    <pre class="conversation-media-markdown-source">
      <code>{text}</code>
    </pre>
  );
  return (
    <article
      class="conversation-media-markdown"
      aria-label={file.filename}
      tabIndex={showSource || !markdown ? 0 : undefined}
    >
      {renderHtml ? (
        <Suspense fallback={<p>Loading HTML preview…</p>}>
          <HtmlPreview text={text} fallback={sourceCode} />
        </Suspense>
      ) : nodes && !showSource ? (
        <MarkdownContent nodes={nodes} mentions={[]} mentionAll={false} />
      ) : (
        sourceCode
      )}
    </article>
  );
}
