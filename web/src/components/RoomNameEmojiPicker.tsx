import { useMemo, useState } from "preact/hooks";
import { matchingEmoji } from "../features/conversation/emojis.ts";
import { EmojiGrid } from "./EmojiGrid.tsx";

export function RoomNameEmojiPicker({
  disabled,
  select,
}: {
  disabled: boolean;
  select: (emoji: string) => void;
}) {
  const [query, setQuery] = useState("");
  const choices = useMemo(() => matchingEmoji(1, query, []), [query]);

  return (
    <div class="conversation-room-emoji">
      <input
        type="search"
        aria-label="Search emoji"
        placeholder="Search emoji"
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.preventDefault();
        }}
      />
      <EmojiGrid
        items={choices}
        label="Emoji"
        disabled={disabled}
        select={select}
      />
    </div>
  );
}
