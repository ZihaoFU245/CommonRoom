import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { useSettingsMotion } from "../hooks/useSettingsMotion.ts";
import { PickerIcon } from "./PickerIcon.tsx";

const RoomNameEmojiPicker = lazy(() =>
  import("./RoomNameEmojiPicker.tsx").then((module) => ({
    default: module.RoomNameEmojiPicker,
  })),
);

export function EditableName({
  value,
  roomTitle = false,
  onSave,
}: {
  value: string;
  roomTitle?: boolean;
  onSave: ((value: string) => Promise<void>) | undefined;
}) {
  const label = roomTitle ? "Room name" : "Display name";
  const motion = useSettingsMotion<HTMLDivElement>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  const readOnlyRow = useRef<HTMLDivElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const editing = !!onSave && draft !== undefined;
  useLayoutEffect(() => {
    if (editing)
      focusControl(field.current, {
        preventScroll: true,
        allowTextEntry: true,
      });
    else if (restoreFocus.current) {
      focusControl(editButton.current, { preventScroll: true });
      restoreFocus.current = false;
    }
  }, [editing]);

  function finishEditing() {
    editor.current?.setAttribute("inert", "");
    restoreFocus.current = true;
    setDraft(undefined);
    setEmojiOpen(false);
    setError("");
  }

  async function save() {
    if (!onSave || !editing || draft === undefined || saving) return;
    if (draft === value) {
      finishEditing();
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      finishEditing();
      setSaved(true);
    } catch (cause) {
      setError(saveErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  function insertEmoji(emoji: string) {
    const input = field.current;
    if (!input || draft === undefined) return;
    const start = input.selectionStart ?? draft.length;
    const end = input.selectionEnd ?? start;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    if (input.maxLength >= 0 && next.length > input.maxLength) return;
    setDraft(next);
    setEmojiOpen(false);
    setError("");
    focusControl(input, { preventScroll: true, allowTextEntry: true });
    requestAnimationFrame(() =>
      input.setSelectionRange(start + emoji.length, start + emoji.length),
    );
  }

  const editorBody = (
    <div ref={motion} class={roomTitle ? "conversation-room-title" : undefined}>
      {editing ? (
        <form
          key="editor"
          ref={editor}
          onSubmit={(event) => {
            event.preventDefault();
            save().catch((cause: unknown) => setError(saveErrorMessage(cause)));
          }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || saving) return;
            event.preventDefault();
            event.stopPropagation();
            if (emojiOpen) {
              setEmojiOpen(false);
              focusControl(field.current, { preventScroll: true });
            } else finishEditing();
          }}
        >
          <div
            class={
              roomTitle
                ? "conversation-room-name-field"
                : "conversation-appearance-field"
            }
          >
            {roomTitle && <span aria-hidden="true">#</span>}
            <input
              ref={field}
              aria-label={label}
              value={draft}
              autoComplete={roomTitle ? "off" : "nickname"}
              maxLength={roomTitle ? undefined : 256}
              spellcheck={false}
              readOnly={saving}
              onInput={(event) => {
                setDraft(event.currentTarget.value);
                setError("");
              }}
            />
            <button
              type="button"
              class={roomTitle ? undefined : "conversation-appearance-action"}
              aria-label="Choose emoji"
              aria-expanded={emojiOpen}
              disabled={saving}
              onClick={() => setEmojiOpen(!emojiOpen)}
            >
              <PickerIcon name="sticker" />
            </button>
            <button
              type="submit"
              class={roomTitle ? undefined : "conversation-appearance-action"}
              aria-label={`Save ${label.toLowerCase()}`}
              disabled={saving}
            >
              <PickerIcon name="check" />
            </button>
          </div>
          {emojiOpen && (
            <Suspense fallback={null}>
              <RoomNameEmojiPicker disabled={saving} select={insertEmoji} />
            </Suspense>
          )}
          {error && (
            <p class="account-error" role="alert">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div
          class={
            roomTitle
              ? "conversation-room-name"
              : "conversation-appearance-value"
          }
          key="name"
          ref={readOnlyRow}
        >
          {roomTitle ? (
            <h2>#{value}</h2>
          ) : (
            <span class="conversation-appearance-name-text">{value}</span>
          )}
          {onSave && (
            <button
              type="button"
              ref={editButton}
              class={
                roomTitle
                  ? "conversation-pen"
                  : "conversation-appearance-action conversation-pen"
              }
              aria-label={`Edit ${label.toLowerCase()}`}
              onClick={() => {
                readOnlyRow.current?.setAttribute("inert", "");
                setSaved(false);
                setDraft(value);
              }}
            />
          )}
        </div>
      )}
    </div>
  );
  return roomTitle ? (
    editorBody
  ) : (
    <div class="conversation-appearance-name">
      <span class="conversation-appearance-label">{label}</span>
      {editorBody}
      <p class="visually-hidden" role="status">
        {saved ? "Display name saved." : ""}
      </p>
    </div>
  );
}
