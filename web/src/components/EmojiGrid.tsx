import { memo } from "preact/compat";
import type { matchingEmoji } from "../features/conversation/emojis.ts";

export const EmojiGrid = memo(function EmojiGrid({
  items,
  label,
  disabled,
  select,
}: {
  items: ReturnType<typeof matchingEmoji>;
  label: string;
  disabled: boolean;
  select: (emoji: string) => void;
}) {
  return (
    <div class="emoji-grid" role="group" aria-label={label}>
      {items.map(([, emoji, name]) => (
        <button
          type="button"
          key={emoji}
          title={name}
          aria-label={name}
          disabled={disabled}
          onClick={() => select(emoji)}
        >
          {emoji}
        </button>
      ))}
    </div>
  );
});
