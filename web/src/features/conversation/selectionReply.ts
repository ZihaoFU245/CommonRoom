import type { Reply } from "../../api/protocol.ts";

export type SelectionExcerpt = { text: string; offset?: number | undefined };
export type ReplyJumpTarget = {
  id?: string;
  sequence?: number | undefined;
  excerpt?: SelectionExcerpt;
};
export type SelectionQuote = Reply & Pick<SelectionExcerpt, "offset">;

export interface SelectionReply {
  key: number;
  quote: SelectionQuote;
  answer: string;
  ready: boolean;
}

const sourcePattern = /^#message-([a-z0-9-]+):([0-9]+)(?::([0-9]+))?$/iu;

export function selectionReplySource(href: string) {
  const [, id, rawSequence, rawOffset] = sourcePattern.exec(href) ?? [];
  const sequence = Number(rawSequence);
  const offset = Number(rawOffset);
  return id && Number.isSafeInteger(sequence)
    ? {
        id,
        sequence,
        offset: Number.isSafeInteger(offset) ? offset : undefined,
      }
    : null;
}

function literalMarkdown(text: string, quote = true) {
  const escaped = text.replace(
    /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/gu,
    (character) => {
      if (character === "@") return quote ? "&#64;" : "@";
      return `\\${character}`;
    },
  );
  return escaped.replace(/^[ \t]+/u, (indent) =>
    indent.replace(/ /gu, "&#32;").replace(/\t/gu, "&#9;"),
  );
}

// Quoted text and inline answers are literal, so neither can introduce a
// Markdown block, notification mention from a quote, or another source link.
export function selectionReplyMarkdown(replies: readonly SelectionReply[]) {
  return replies
    .map(({ quote, answer }) => {
      const excerpt = quote.text
        .split("\n")
        .map((line) => `> ${literalMarkdown(line)}`)
        .join("\n");
      const offset = quote.offset === undefined ? "" : `:${quote.offset}`;
      const source = `#message-${quote.id}:${quote.sequence ?? 0}${offset}`;
      const author = literalMarkdown(quote.from);
      const response = answer
        .trim()
        .split("\n")
        .map((line) => literalMarkdown(line, false))
        .join("\n");
      return `> [${author}](${source})\n>\n${excerpt}\n\n${response}`;
    })
    .join("\n\n");
}

export function selectionReplyTail(text: string, markdown: boolean) {
  return markdown
    ? text
    : text
        .split("\n")
        .map((line) => literalMarkdown(line, false))
        .join("\n");
}
