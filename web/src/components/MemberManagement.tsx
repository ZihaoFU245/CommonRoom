import { useContext, useId, useRef, useState } from "preact/hooks";
import { api } from "../api/client.ts";
import type { Room, Snapshot } from "../api/protocol.ts";
import { configuredName } from "../features/preferences/displayNames.ts";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import { Avatar } from "./Avatar.tsx";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";
import { PickerIcon } from "./PickerIcon.tsx";

export function MemberManagement({
  room,
  state,
}: {
  room: Room;
  state: Snapshot;
}) {
  const names = useContext(DisplayNamesContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [added, setAdded] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const eligible = state.users.filter(
    (name) => !room.members.includes(name) && !added.includes(name),
  );
  const pending = selected.filter((name) => eligible.includes(name));

  async function add() {
    if (saving || !pending.length) return;
    setSaving(true);
    setError("");
    setFeedback("");
    let count = 0;
    const failures: string[] = [];
    try {
      for (const name of pending) {
        try {
          await api.updateRoom(room.id, { action: "add", username: name });
          setAdded((current) => [...current, name]);
          setSelected((current) => current.filter((value) => value !== name));
          count++;
        } catch (cause) {
          failures.push(`@${name}: ${saveErrorMessage(cause)}`);
        }
      }
      if (count)
        setFeedback(
          count === 1 ? "1 member added." : `${count} members added.`,
        );
      if (failures.length) setError(failures.join(" "));
      else dialog.current?.close();
    } finally {
      setSaving(false);
    }
  }

  return (
    <li class="conversation-member-row">
      <button
        type="button"
        class="conversation-member-contact"
        aria-haspopup="dialog"
        onClick={() => {
          setSelected([]);
          setAdded([]);
          setError("");
          setFeedback("");
          dialog.current?.showModal();
        }}
      >
        <span
          class="conversation-member-avatar conversation-add-avatar"
          aria-hidden="true"
        >
          <PickerIcon name="plus" />
        </span>
        <strong>Add member</strong>
      </button>
      <dialog
        ref={dialog}
        {...lightDismissDialog(!saving)}
        class="delete-confirmation conversation-management-dialog"
        aria-labelledby={title}
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <h1 id={title}>Add members</h1>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            add().catch((cause: unknown) => setError(saveErrorMessage(cause)));
          }}
        >
          <div class="conversation-member-picker">
            {eligible.length === 0 && <p>No users available to add.</p>}
            {eligible.map((name) => {
              const label = configuredName(names, name) ?? name;
              return (
                <label class="conversation-member-picker-row" key={name}>
                  <input
                    type="checkbox"
                    checked={selected.includes(name)}
                    disabled={saving}
                    onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setSelected((current) =>
                        checked
                          ? [...current, name]
                          : current.filter((value) => value !== name),
                      );
                    }}
                  />
                  <span class="conversation-member-avatar" aria-hidden="true">
                    <span>{Array.from(label)[0]?.toUpperCase()}</span>
                    <Avatar url={state.avatars?.[name]} name={name} />
                  </span>
                  <span>
                    <strong>{label}</strong>
                    <small>@{name}</small>
                  </span>
                </label>
              );
            })}
          </div>
          {saving && <p role="status">Adding members…</p>}
          {error && (
            <p class="account-error" role="alert">
              {error}
            </p>
          )}
          <div class="delete-confirmation-actions">
            <button
              type="button"
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button
              type="submit"
              class="confirm-delete"
              disabled={saving || !pending.length}
            >
              Add
            </button>
          </div>
        </form>
      </dialog>
      {feedback && (
        <p class="account-summary" role="status">
          {feedback}
        </p>
      )}
    </li>
  );
}
