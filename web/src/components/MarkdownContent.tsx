import { serverBaseUrl } from "../api/server.ts";
import { ExternalImage } from "./ExternalImage.tsx";
import { MediaDownload } from "./MediaDownload.tsx";
import { ManagedAttachment } from "./ManagedAttachment.tsx";
import { attachmentKind, managedMediaLink } from "../api/media.ts";
import { createElement } from "preact";
import type { ComponentChildren } from "preact";
import { lazy, memo, Suspense } from "preact/compat";
import type { MarkdownNode } from "../features/conversation/markdown.ts";
import { mentionedText } from "../features/conversation/interactions.ts";
import { Mention } from "./Mention.tsx";
const Attachment = lazy(() =>
  import("./Attachment.tsx").then((module) => ({ default: module.Attachment })),
);
const DocumentAttachment = lazy(() =>
  import("./DocumentAttachment.tsx").then((module) => ({
    default: module.DocumentAttachment,
  })),
);
const Math = lazy(() =>
  import("./Math.tsx")
    .then((module) => ({ default: module.Math }))
    .catch(() => ({
      default: ({ source }: { source: string }) => <>{source}</>,
    })),
);
export const MarkdownContent = memo(function MarkdownContent({
  nodes,
  layoutPending = false,
  mentions,
  mentionAll,
  renderHtml,
  allowAttachmentHtml = false,
}: {
  nodes: MarkdownNode[];
  layoutPending?: boolean;
  mentions: string[];
  mentionAll: boolean;
  renderHtml?: (source: string, index: number) => ComponentChildren;
  allowAttachmentHtml?: boolean;
}) {
  function render(
    nodes: MarkdownNode[],
    code = false,
    linked = false,
  ): ComponentChildren {
    return nodes.map((node, index) => {
      if (typeof node === "string")
        return code
          ? node
          : mentionedText(node, mentions, mentionAll).map((part, i) =>
              part.mention ? (
                <Mention
                  key={i}
                  text={part.text}
                  roomWide={mentionAll && part.text === "@all"}
                />
              ) : (
                part.text
              ),
            );
      if (node.html)
        return (
          renderHtml?.(node.html.source, node.html.index) ?? node.html.source
        );
      if (node.math)
        return (
          <Suspense key={index} fallback={node.math.source}>
            <Math source={node.math.source} display={node.math.display} />
          </Suspense>
        );
      const managed = managedMediaLink(
        node.image?.src ?? node.href ?? "",
        serverBaseUrl(),
      );
      if (node.image) {
        const { src, alt } = node.image;
        const image = <ExternalImage src={src} alt={alt} />;
        return managed ? (
          <ManagedAttachment
            key={`${index}:${managed.id}`}
            id={managed.id}
            renderContent={(info) => (
              <ExternalImage
                src={src}
                alt={alt}
                previewFile={linked || info?.library ? undefined : info}
              />
            )}
          />
        ) : (
          image
        );
      }
      if (managed && node.href && node.tag === "a") {
        const href = new URL(node.href, serverBaseUrl()).href;
        const children = render(node.children, code, true);
        const fallback = <MediaDownload href={href}>{children}</MediaDownload>;
        return (
          <ManagedAttachment
            key={`${index}:${managed.id}`}
            id={managed.id}
            renderContent={(info) => {
              if (
                !info ||
                node.children.some(
                  (child) => typeof child !== "string" && child.image,
                )
              )
                return fallback;
              const kind = attachmentKind(info.content_type);
              if (kind === "svg")
                return (
                  <ExternalImage
                    src={href}
                    alt={info.filename}
                    cacheImage={false}
                    previewFile={linked || info.library ? undefined : info}
                  />
                );
              if (info.content_type.startsWith("image/")) return fallback;
              return (
                <Suspense fallback={fallback}>
                  {kind === "audio" || kind === "video" ? (
                    <Attachment href={href} kind={kind}>
                      {children}
                    </Attachment>
                  ) : (
                    <DocumentAttachment
                      file={info}
                      href={href}
                      allowHtml={allowAttachmentHtml}
                      fallback={fallback}
                    />
                  )}
                </Suspense>
              );
            }}
          />
        );
      }
      const attachmentParagraph =
        node.tag === "p" &&
        node.children.some(
          (child) =>
            typeof child !== "string" &&
            child.href &&
            managedMediaLink(child.href, serverBaseUrl()),
        );
      return createElement(
        attachmentParagraph ? "div" : node.tag,
        {
          key: index,
          ...(attachmentParagraph
            ? { class: "markdown-attachment-paragraph" }
            : {}),
          ...(node.href
            ? {
                href: node.href,
                target: "_blank",
                rel: "noopener noreferrer",
              }
            : {}),
          ...(node.start ? { start: node.start } : {}),
        },
        render(
          node.children,
          code || node.tag === "code",
          linked || !!node.href,
        ),
      );
    });
  }
  return (
    <div
      dir="auto"
      class="message-markdown"
      data-layout-pending={layoutPending ? "" : undefined}
    >
      {render(nodes)}
    </div>
  );
});
