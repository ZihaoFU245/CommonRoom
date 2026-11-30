import { lazy, memo, Suspense } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import { api } from "../api/client.ts";
import { managedMediaLink } from "../api/media.ts";
import { serverBaseUrl } from "../api/server.ts";
import {
  markdownNodes,
  type MarkdownNode,
} from "../features/conversation/markdown.ts";
import { HtmlSource } from "./HtmlSource.tsx";
import { HtmlCover, type HtmlCoverProps } from "./HtmlCover.tsx";
import type { ComponentChildren } from "preact";
import {
  htmlFragments,
  restoreHtmlFragments,
} from "../features/conversation/htmlFragments.ts";
import { MarkdownContent } from "./MarkdownContent.tsx";
const HtmlMarkdown = lazy(() =>
  import("./HtmlMarkdownGate.tsx")
    .then((module) => ({
      default: module.HtmlMarkdownGate,
    }))
    .catch(() => ({
      default: (props: HtmlCoverProps & { fallback: ComponentChildren }) => {
        const error = (
          <p role="status">Unable to load HTML preview. Reload to retry.</p>
        );
        return <HtmlCover {...props}>{error}</HtmlCover>;
      },
    })),
);
const MathMarkdown = lazy(() =>
  import("./MathMarkdown.tsx")
    .then((module) => ({
      default: module.MathMarkdown,
    }))
    .catch(() => ({ default: ({ text }: { text: string }) => <p>{text}</p> })),
);
// Only standalone image nodes and managed links with verified image metadata
// can exempt a message from folding. Captions and surrounding markup count as content.
function imageAttachmentIds(nodes: MarkdownNode[], base: string) {
  let hasImage = false;
  const ids = new Set<string>();
  for (const paragraph of nodes) {
    if (typeof paragraph === "string" || paragraph.tag !== "p") return;
    for (const node of paragraph.children) {
      if (typeof node === "string") {
        if (node.trim()) return;
        continue;
      }
      if (node.tag === "br") continue;
      if (node.image) {
        hasImage = true;
        continue;
      }
      if (node.tag !== "a" || !node.href) return;
      const linkedImage = node.children.some(
        (child) => typeof child !== "string" && child.image,
      );
      if (linkedImage) {
        if (
          !node.children.every((child) =>
            typeof child === "string"
              ? !child.trim()
              : child.image || child.tag === "br",
          )
        )
          return;
      } else {
        const attachment = managedMediaLink(node.href, base);
        if (!attachment) return;
        ids.add(attachment.id);
      }
      hasImage = true;
    }
  }
  return hasImage ? [...ids] : undefined;
}

export interface MarkdownProps {
  text: string;
  mentions: string[];
  mentionAll?: boolean;
  messageKey: string;
  allowHtml: boolean;
  latex: boolean;
  imageOnly: boolean;
  onImageOnly: (text: string, imageOnly: boolean) => void;
}
export const Markdown = memo(function Markdown(props: MarkdownProps) {
  const parts = useMemo(() => htmlFragments(props.text), [props.text]);
  const nodes = useMemo(
    () => restoreHtmlFragments(markdownNodes(parts.markdown), parts.fragments),
    [parts],
  );
  const base = serverBaseUrl();
  const attachmentIds = useMemo(
    () => imageAttachmentIds(nodes, base),
    [nodes, base],
  );
  const cachedImageOnly = attachmentIds?.every(
    (id) => api.cachedMediaStatus(id)?.content_type === "image/svg+xml",
  );
  const [verified, setVerified] = useState<string[]>();
  useEffect(() => {
    if (!attachmentIds?.length || cachedImageOnly) return;
    const controller = new AbortController();
    Promise.all(
      attachmentIds.map((id) => api.mediaStatus(id, controller.signal)),
    ).then(
      (files) => {
        if (
          !controller.signal.aborted &&
          files.every((file) => file.content_type === "image/svg+xml")
        )
          setVerified(attachmentIds);
      },
      () => {
        // Unavailable metadata keeps the regular Markdown representation.
      },
    );
    return () => controller.abort();
  }, [attachmentIds, cachedImageOnly]);
  const imageOnly =
    cachedImageOnly === true ||
    (attachmentIds !== undefined && attachmentIds === verified);
  // The parent applies the new folding mode after this commit. Reserve any
  // measured row height until the temporary folded layout has disappeared.
  const layoutPending = imageOnly !== props.imageOnly;
  const { onImageOnly, text } = props;
  useLayoutEffect(
    () => onImageOnly(text, imageOnly),
    [imageOnly, onImageOnly, text],
  );

  const renderHtml = (source: string, index: number) => {
    if (!props.allowHtml) return <HtmlSource key={index} text={source} />;
    const cover: HtmlCoverProps = {
      text: source,
      messageKey: props.messageKey,
      choiceKey: JSON.stringify([props.messageKey, index]),
      consentText: props.text,
    };
    const fallback = <HtmlSource text={source} />;
    return (
      <Suspense key={index} fallback={<HtmlCover {...cover} />}>
        <HtmlMarkdown {...cover} fallback={fallback} />
      </Suspense>
    );
  };
  const plain = (
    <MarkdownContent
      nodes={nodes}
      layoutPending={layoutPending}
      mentions={props.mentions}
      mentionAll={props.mentionAll ?? false}
      renderHtml={renderHtml}
      allowAttachmentHtml={props.allowHtml}
    />
  );
  return props.latex ? (
    <Suspense fallback={plain}>
      <MathMarkdown
        text={parts.markdown}
        mentions={props.mentions}
        mentionAll={props.mentionAll ?? false}
        fragments={parts.fragments}
        layoutPending={layoutPending}
        renderHtml={renderHtml}
        allowAttachmentHtml={props.allowHtml}
      />
    </Suspense>
  ) : (
    plain
  );
});
