import { useMemo } from "preact/hooks";
import { mathMarkdownNodes } from "../features/conversation/mathMarkdown.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
import type { ComponentChildren } from "preact";
import {
  restoreHtmlFragments,
  type HtmlFragment,
} from "../features/conversation/htmlFragments.ts";
export function MathMarkdown({
  text,
  mentions,
  mentionAll,
  fragments = [],
  layoutPending = false,
  renderHtml,
  allowAttachmentHtml = false,
}: {
  text: string;
  mentions: string[];
  mentionAll: boolean;
  fragments?: HtmlFragment[];
  layoutPending?: boolean;
  renderHtml?: (source: string, index: number) => ComponentChildren;
  allowAttachmentHtml?: boolean;
}) {
  const nodes = useMemo(
    () => restoreHtmlFragments(mathMarkdownNodes(text), fragments),
    [text, fragments],
  );
  return (
    <MarkdownContent
      nodes={nodes}
      layoutPending={layoutPending}
      mentions={mentions}
      mentionAll={mentionAll}
      {...(renderHtml ? { renderHtml } : {})}
      allowAttachmentHtml={allowAttachmentHtml}
    />
  );
}
