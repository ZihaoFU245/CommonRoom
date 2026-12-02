import { useId, useRef, useState } from "preact/hooks";
import { api } from "../api/client.ts";
import type { CleanupPreview } from "../api/roomCleanup.ts";
import type { Room } from "../api/protocol.ts";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { ScopePicker } from "./settings/ScopePicker.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

const units = [
  { id: "h", label: "Hours" },
  { id: "d", label: "Days" },
  { id: "w", label: "Weeks" },
  { id: "all", label: "All history" },
];
export function ClearChat({ room }: { room: Room }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const amountId = useId();
  const unitId = useId();
  const generation = useRef(0);
  const [amount, setAmount] = useState("7");
  const [unit, setUnit] = useState("d");
  const [preview, setPreview] = useState<CleanupPreview>();
  const [busy, setBusy] = useState<"match" | "clear">();
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  function invalidate() {
    setPreview(undefined);
    setError("");
  }
  async function run(clear: boolean) {
    if (busy || (clear && (!preview || !preview.messages))) return;
    const version = generation.current;
    setBusy(clear ? "clear" : "match");
    setError("");
    try {
      if (clear && preview) {
        await api.clearRoomHistory(room.id, preview.preview);
        if (version !== generation.current) return;
        setFeedback(
          `Cleared ${preview.messages} ${preview.messages === 1 ? "message" : "messages"}.`,
        );
        dialog.current?.close();
      } else {
        setPreview(undefined);
        const result = await api.previewRoomCleanup(
          room.id,
          unit === "all" ? "-1" : `${amount}${unit}`,
        );
        if (version === generation.current) setPreview(result);
      }
    } catch (cause) {
      if (version === generation.current) {
        setPreview(undefined);
        setError(saveErrorMessage(cause));
      }
    } finally {
      if (version === generation.current) setBusy(undefined);
    }
  }
  return (
    <div class="conversation-management-action">
      <button
        type="button"
        class="conversation-settings-row conversation-settings-danger"
        aria-haspopup="dialog"
        onClick={(event) => {
          focusControl(event.currentTarget);
          generation.current++;
          setBusy(undefined);
          setAmount("7");
          setUnit("d");
          invalidate();
          setFeedback("");
          dialog.current?.showModal();
        }}
      >
        <PickerIcon name="clear" />
        <span>Clear chat</span>
      </button>
      <dialog
        ref={dialog}
        {...lightDismissDialog(!busy)}
        class="delete-confirmation conversation-management-dialog conversation-cleanup-dialog"
        aria-labelledby={title}
        aria-describedby={description}
        onClose={(event) => {
          if (event.currentTarget.open) return;
          generation.current++;
          setBusy(undefined);
          setPreview(undefined);
        }}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <h1 id={title}>Clear chat</h1>
        <p id={description}>
          Permanently remove messages from #{room.name} for everyone. Match the
          time range first, then review and clear. This cannot be undone.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            run(false).catch((cause: unknown) =>
              setError(saveErrorMessage(cause)),
            );
          }}
        >
          <fieldset class="conversation-rule-fields" disabled={Boolean(busy)}>
            <div class="conversation-rule-field">
              <label for={unitId} id={`${unitId}-label`}>
                Messages older than
              </label>
              <ScopePicker
                id={unitId}
                label="Messages older than"
                labelId={`${unitId}-label`}
                scopes={units}
                selected={
                  units.find(({ id }) => id === unit) ?? {
                    id: "d",
                    label: "Days",
                  }
                }
                saving={Boolean(busy)}
                onChoose={(value) => {
                  setUnit(value ?? "d");
                  invalidate();
                }}
              />
            </div>
            {unit !== "all" && (
              <label for={amountId}>
                Number of{" "}
                {units.find(({ id }) => id === unit)?.label.toLowerCase()}
                <input
                  id={amountId}
                  type="number"
                  min="1"
                  max="1000000"
                  step="1"
                  required
                  value={amount}
                  onInput={(event) => {
                    setAmount(event.currentTarget.value);
                    invalidate();
                  }}
                />
              </label>
            )}
          </fieldset>
          <div class="conversation-cleanup-preview" role="status">
            {busy ? (
              <p>
                {busy === "match"
                  ? "Matching messages…"
                  : "Clearing matched messages…"}
              </p>
            ) : preview ? (
              <>
                <p>
                  <strong>
                    {preview.messages}{" "}
                    {preview.messages === 1
                      ? "message matches"
                      : "messages match"}
                  </strong>{" "}
                  · {preview.attachments} attachment references.
                </p>
                {preview.cutoff !== null && (
                  <p>
                    Before{" "}
                    {new Date((preview.cutoff ?? 0) * 1000).toLocaleString()}.
                  </p>
                )}
                <p>
                  {preview.messages
                    ? "Review this match before clearing. If the chat changes, match again."
                    : "No messages match. Nothing will be cleared."}
                </p>
              </>
            ) : (
              <p>
                Match messages to preview what will be removed. Nothing has been
                changed.
              </p>
            )}
          </div>
          {error && (
            <p class="account-error" role="alert">
              {error}
            </p>
          )}
          <div class="delete-confirmation-actions conversation-cleanup-actions">
            <button
              type="button"
              autoFocus
              disabled={Boolean(busy)}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" disabled={Boolean(busy)}>
              {preview ? "Match again" : "Match messages"}
            </button>
            <button
              type="button"
              class="confirm-exit"
              disabled={Boolean(busy) || !preview?.messages}
              onClick={() => {
                run(true).catch((cause: unknown) =>
                  setError(saveErrorMessage(cause)),
                );
              }}
            >
              Clear messages
            </button>
          </div>
        </form>
      </dialog>
      {feedback && (
        <p class="account-summary" role="status">
          {feedback}
        </p>
      )}
    </div>
  );
}
