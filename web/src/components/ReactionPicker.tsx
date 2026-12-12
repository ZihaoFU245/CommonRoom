import { lazy, Suspense } from "preact/compat";
import { useId, useRef, useState } from "preact/hooks";
import { useEvent } from "../hooks/useEvent.ts";
import { useSettingsMotion } from "../hooks/useSettingsMotion.ts";
import { AppErrorBoundary } from "./AppErrorBoundary.tsx";

const ReactionEmojiGrid = lazy(() => import("./ReactionEmojiGrid.tsx"));
const presets = [
  ["😂", "Face with Tears of Joy"],
  ["❤️", "Red Heart"],
  ["😭", "Loudly Crying Face"],
  ["🤣", "Rolling on the Floor Laughing"],
  ["👍", "Thumbs Up"],
] as const;

export function ReactionPicker({
  disabled,
  value,
  onInput,
  onSelect,
}: {
  disabled: boolean;
  value: string;
  onInput: (value: string) => void;
  onSelect: (reaction: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const emojiListId = useId();
  const emojiList = useRef<HTMLDivElement>(null);
  const content = useSettingsMotion<HTMLDivElement>();
  const select = useEvent(onSelect);
  return (
    <div ref={content} class="reaction-picker-content">
      <div class="reaction-choices">
        {presets.map(([emoji, name]) => (
          <button
            key={emoji}
            type="button"
            disabled={disabled}
            aria-label={`Add reaction ${emoji}`}
            title={name}
            onClick={() => select(emoji)}
          >
            {emoji}
          </button>
        ))}
        <button
          class="reaction-more"
          type="button"
          disabled={disabled}
          aria-label={expanded ? "Hide more emoji" : "Show more emoji"}
          aria-expanded={expanded}
          aria-controls={expanded ? emojiListId : undefined}
          onClick={() => {
            if (emojiList.current) emojiList.current.inert = true;
            setExpanded(!expanded);
          }}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      {expanded && (
        <div
          ref={emojiList}
          class="reaction-emoji-scroll"
          id={emojiListId}
          key={emojiListId}
        >
          <AppErrorBoundary
            scope="Reaction emoji"
            fallback={<p role="status">Couldn’t load more emoji.</p>}
          >
            <Suspense fallback={<p role="status">Loading emoji…</p>}>
              <ReactionEmojiGrid disabled={disabled} select={select} />
            </Suspense>
          </AppErrorBoundary>
        </div>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (disabled || !value.trim()) return;
          select(value);
          onInput("");
        }}
      >
        <input
          name="reaction"
          aria-label="Custom reaction"
          placeholder="Emoji or text"
          value={value}
          onInput={(event) => onInput(event.currentTarget.value)}
        />
        <button disabled={disabled || !value.trim()}>Add</button>
      </form>
    </div>
  );
}
