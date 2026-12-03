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
  const nameColor = useNameColor(excerpt ? "" : quote.from);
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
      {excerpt ? (
        <strong class="excerpt-attribution">
          <span>Sender-supplied excerpt</span>
          {" · "}
          <bdi>{quote.from}</bdi>
        </strong>
      ) : (
        <strong data-name-color={nameColor}>
          <DisplayName name={quote.from} />
        </strong>
      )}
      <span dir="auto">{quote.text}</span>
    </button>
  );
}
