import { matchingEmoji } from "../features/conversation/emojis.ts";
import { EmojiGrid } from "./EmojiGrid.tsx";

const smileysAndPeople = matchingEmoji(1, "", []);

export default function ReactionEmojiGrid({
  disabled,
  select,
}: {
  disabled: boolean;
  select: (emoji: string) => void;
}) {
  return (
    <EmojiGrid
      items={smileysAndPeople}
      label="Smileys & people"
      disabled={disabled}
      select={select}
    />
  );
}
