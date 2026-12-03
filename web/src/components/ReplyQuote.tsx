import { createContext } from "preact";
import type { Reply } from "../api/protocol.ts";
import type {
  ReplyJumpTarget,
  SelectionExcerpt,
} from "../features/conversation/selectionReply.ts";
import { DisplayName } from "./DisplayName.tsx";
import { useNameColor } from "./NameColorContext.ts";

export const ReplyJumpContext = createContext<
  ((target: ReplyJumpTarget) => void) | undefined
>(undefined);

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
      <span dir="auto">{quote.text}</span>
    </button>
  );
}
