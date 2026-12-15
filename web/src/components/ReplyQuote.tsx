import { createContext } from "preact";
import { useState } from "preact/hooks";
import expiredIcon from "../assets/attachment-expired.svg?no-inline";
import { mediaFilePath } from "../api/mediaFile.ts";
import type { Reply } from "../api/protocol.ts";
import { serverBaseUrl } from "../api/server.ts";
import { useFileUrl } from "../hooks/useFileUrl.ts";
import type {
  ReplyJumpTarget,
  SelectionExcerpt,
} from "../features/conversation/selectionReply.ts";
import { DisplayName } from "./DisplayName.tsx";
import { useNameColor } from "./NameColorContext.ts";

export const ReplyJumpContext = createContext<
  ((target: ReplyJumpTarget) => void) | undefined
>(undefined);

/** Build the same-origin file URL only for a canonical media ID. */
function replyQuoteImageHref(mediaId: string | undefined) {
  if (!mediaId) return undefined;
  const parsed = mediaFilePath(`/api/media/${mediaId}/file`);
  return parsed?.kind === "media" && parsed.id === mediaId
    ? new URL(`api/media/${mediaId}/file`, serverBaseUrl()).href
    : undefined;
}

function ReplyQuoteImage({ href, svg }: { href: string; svg: boolean }) {
  const file = useFileUrl(href, { image: !svg });
  const [failed, setFailed] = useState(false);
  if (failed || file.error)
    return (
      <span class="reply-quote-media">
        <img src={expiredIcon} width="20" height="20" alt="" />
        Media unavailable
      </span>
    );
  if (!file.url) return null;
  return (
    <span class="reply-quote-media">
      <img
        class="reply-quote-image"
        src={file.url}
        {...(file.crossOrigin ? { crossOrigin: file.crossOrigin } : {})}
        onError={() => setFailed(true)}
        alt=""
        loading="lazy"
        decoding="async"
      />
    </span>
  );
}

export function ReplyQuote({
  quote,
  onJump,
  excerpt,
}: {
  quote: Reply;
  onJump: (target: ReplyJumpTarget) => void;
  excerpt?: SelectionExcerpt;
}) {
  const nameColor = useNameColor(quote.from);
  const image = replyQuoteImageHref(quote.media_id);
  return (
    <button
      type="button"
      class="reply-quote"
      onClick={() =>
        onJump(
          excerpt ? { id: quote.id, sequence: quote.sequence, excerpt } : quote,
        )
      }
      title={
        quote.sequence
          ? "Jump to original message"
          : "Jump to original message if it is loaded"
      }
    >
      <strong data-name-color={excerpt ? undefined : nameColor}>
        {excerpt ? <bdi>{quote.from}</bdi> : <DisplayName name={quote.from} />}
      </strong>
      {image && (
        <ReplyQuoteImage
          key={image}
          href={image}
          svg={quote.media_svg === true}
        />
      )}
      {quote.text && <span dir="auto">{quote.text}</span>}
    </button>
  );
}
