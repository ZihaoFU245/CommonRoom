import type { RefObject } from "preact";
import { useId } from "preact/hooks";

export function ResetDefaultsDialog({
  dialog,
  description,
  onConfirm,
}: {
  dialog: RefObject<HTMLDialogElement>;
  description: string;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <dialog
      ref={dialog}
      class="delete-confirmation"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onClose={(event) => {
        const confirmed = event.currentTarget.returnValue === "reset";
        event.currentTarget.returnValue = "";
        if (confirmed) onConfirm();
      }}
    >
      <h2 id={titleId}>Reset to global defaults?</h2>
      <p id={descriptionId}>{description}</p>
      <form method="dialog" class="delete-confirmation-actions">
        <button type="submit" value="cancel" autoFocus>
          Cancel
        </button>
        <button type="submit" value="reset" class="confirm-delete">
          Reset
        </button>
      </form>
    </dialog>
  );
}
