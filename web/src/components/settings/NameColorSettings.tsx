import { focusControl } from "../../features/preferences/inputFocus.ts";
import {
  ScopePicker,
  Chevron,
  useSettingsMenu,
  focusSettingsControl,
} from "./ScopePicker.tsx";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { saveErrorMessage } from "../../features/preferences/saveFeedback.ts";
import {
  canSetRoomNameColor,
  nameColorLabel,
  nameColorOf,
  nameColors,
  type NameColor,
} from "../../features/preferences/nameColors.ts";
import type { SettingsProps } from "./types.ts";
import { PickerIcon } from "../PickerIcon.tsx";
import { useSettingsMotion } from "../../hooks/useSettingsMotion.ts";

interface ColorScope {
  id: string | null;
  label: string;
  colors: Record<string, string> | undefined;
}
function ScopeField({
  scopes,
  selected,
  saving,
  onChoose,
}: {
  scopes: ColorScope[];
  selected: ColorScope;
  saving: boolean;
  onChoose: (id: string | null) => void;
}) {
  return (
    <div class="name-color-setting name-color-scope">
      <span id="name-color-scope-label">Name color scope</span>
      <ScopePicker
        id="name-color-scope"
        label="Name color scope"
        labelId="name-color-scope-label"
        scopes={scopes}
        selected={selected}
        saving={saving}
        onChoose={onChoose}
      />
    </div>
  );
}

function NameColorField({
  roomEditor,
  feedback,
  value,
  fallback,
  fallbackColor,
  username,
  saving,
  onChoose,
}: {
  roomEditor: boolean;
  feedback: string;
  value: NameColor | undefined;
  fallback: string;
  fallbackColor: NameColor | undefined;
  username: string;
  saving: boolean;
  onChoose: (color: NameColor | null) => Promise<void>;
}) {
  const menu = useSettingsMenu();
  const actionMotion = useSettingsMotion<HTMLSpanElement>();
  const idPrefix = roomEditor ? "conversation-" : "";
  const labelId = `${idPrefix}name-color-label`;
  const valueId = `${idPrefix}name-color-value`;
  const optionsId = `${idPrefix}name-color-options`;
  const [draft, setDraft] = useState<NameColor | null>(value ?? null);
  const [failure, setFailure] = useState("");
  const applying = useRef(false);
  const failureElement = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (failure && menu.open)
      failureElement.current?.scrollIntoView({ block: "nearest" });
  }, [failure, menu.open]);
  function toggle() {
    if (saving) return;
    if (!menu.open && !failure) setDraft(value ?? null);
    menu.toggleOpen();
  }
  function apply() {
    if (saving || applying.current) return;
    applying.current = true;
    setFailure("");
    onChoose(draft)
      .then(() => {
        menu.close(menu.container.current?.contains(document.activeElement));
      })
      .catch((error: unknown) => setFailure(saveErrorMessage(error)))
      .finally(() => {
        applying.current = false;
      });
  }
  const options: { color: NameColor | null; label: string }[] = [
    { color: null, label: fallback },
    ...nameColors.map((color) => ({ color, label: nameColorLabel(color) })),
  ];
  const activeColor = roomEditor && menu.open ? draft : value;
  const label = (
    <span
      id={labelId}
      class={roomEditor ? "conversation-appearance-label" : undefined}
    >
      Name color
    </span>
  );
  return (
    <div
      class={
        roomEditor ? "conversation-appearance-color" : "name-color-setting"
      }
    >
      {!roomEditor && label}
      <div
        class={
          roomEditor
            ? "name-color-control conversation-appearance-value"
            : "name-color-control"
        }
        ref={menu.container}
        onKeyDown={(event) => {
          if (!menu.open || event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          menu.close(true);
        }}
      >
        {roomEditor && (
          <div>
            {label}
            <small class="conversation-appearance-color-status" role="status">
              {feedback}
            </small>
          </div>
        )}
        <button
          ref={menu.toggle}
          type="button"
          class={
            roomEditor
              ? "conversation-appearance-color-action"
              : "name-color-toggle"
          }
          aria-haspopup={roomEditor && menu.open ? undefined : "dialog"}
          aria-controls={optionsId}
          aria-expanded={menu.open}
          aria-labelledby={roomEditor ? undefined : `${labelId} ${valueId}`}
          aria-label={
            roomEditor
              ? menu.open
                ? "Save name color"
                : "Edit name color"
              : undefined
          }
          aria-describedby={roomEditor ? valueId : undefined}
          aria-disabled={saving}
          onMouseDown={focusSettingsControl}
          onClick={roomEditor && menu.open ? apply : toggle}
        >
          <span
            class="name-color-swatch"
            data-name-color={activeColor ?? fallbackColor}
          />
          <span id={valueId} class={roomEditor ? "visually-hidden" : undefined}>
            {activeColor ? nameColorLabel(activeColor) : fallback}
          </span>
          {roomEditor ? (
            <span class="conversation-appearance-action" ref={actionMotion}>
              {menu.open ? (
                <PickerIcon key="save" name="check" />
              ) : (
                <span key="edit" class="conversation-pen" aria-hidden="true" />
              )}
            </span>
          ) : (
            <Chevron />
          )}
        </button>
        {menu.open && (
          <div
            id={optionsId}
            class="name-color-picker"
            data-name-popup
            role="dialog"
            aria-label="Name colors"
            aria-busy={saving}
          >
            <div class="name-color-preview" aria-live="polite">
              <strong
                class="message-author"
                data-name-color={draft ?? fallbackColor}
              >
                {username}
              </strong>
              <span>{draft ? nameColorLabel(draft) : fallback}</span>
            </div>
            {options.map(({ color, label }) => (
              <button
                key={label}
                type="button"
                class="name-color-option"
                data-name-color={color ?? fallbackColor}
                aria-pressed={color === draft}
                aria-label={label}
                title={label}
                disabled={saving}
                onMouseDown={focusSettingsControl}
                onClick={() => {
                  setFailure("");
                  setDraft(color);
                  if (roomEditor)
                    focusControl(menu.toggle.current, { preventScroll: true });
                }}
              />
            ))}
            {!roomEditor && (
              <div class="name-color-actions">
                <button
                  type="button"
                  disabled={saving}
                  onMouseDown={focusSettingsControl}
                  onClick={() => {
                    setFailure("");
                    menu.close(true);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  class="primary"
                  aria-disabled={saving}
                  onMouseDown={focusSettingsControl}
                  onClick={(event) => {
                    focusControl(event.currentTarget, { preventScroll: true });
                    apply();
                  }}
                >
                  {saving ? "Saving…" : "Apply"}
                </button>
              </div>
            )}
            {failure && (
              <p ref={failureElement} class="account-error" role="alert">
                {failure}
              </p>
            )}
          </div>
        )}
        {!menu.open && failure && (
          <p class="account-error" role="alert">
            {failure}
          </p>
        )}
      </div>
    </div>
  );
}

/** Scopes come from current grants; the server rechecks each change. */
export function NameColorSettings({
  state,
  onNameColorChange,
  roomId,
}: Pick<SettingsProps, "state" | "onNameColorChange"> & { roomId?: string }) {
  const scopes = [
    { id: null, label: "Everywhere", colors: state.colors },
    ...state.rooms.filter(canSetRoomNameColor).map((room) => ({
      id: room.id,
      label: `#${room.name}`,
      colors: room.colors,
    })),
  ];
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const scope = roomId
    ? scopes.find((item) => item.id === roomId)
    : (scopes.find((item) => item.id === selected) ?? scopes[0]);
  if (!scope) return null;
  const value = nameColorOf(scope.colors ?? {}, state.username);
  async function change(color: NameColor | null) {
    if (!scope || (color ?? undefined) === value) return;
    setSaving(true);
    setFeedback("");
    try {
      await onNameColorChange(color, scope.id);
      setFeedback("Name color saved.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      {!roomId && (
        <ScopeField
          scopes={scopes}
          selected={scope}
          saving={saving}
          onChoose={setSelected}
        />
      )}
      <NameColorField
        key={scope.id ?? "global"}
        roomEditor={Boolean(roomId)}
        feedback={feedback}
        value={value}
        username={state.username}
        fallbackColor={
          scope.id === null
            ? undefined
            : nameColorOf(state.colors ?? {}, state.username)
        }
        fallback={scope.id === null ? "Default" : "Same as everywhere"}
        saving={saving}
        onChoose={change}
      />
      {!roomId && feedback && (
        <p class="account-feedback" role="status">
          {feedback}
        </p>
      )}
    </>
  );
}
