import type { ComponentChildren, RefObject } from "preact";
import { useId, useLayoutEffect } from "preact/hooks";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import { PickerIcon } from "./PickerIcon.tsx";

export function AvatarUploadDialog({
  dialog,
  open,
  title,
  closeLabel,
  busy = false,
  onClose,
  children,
}: {
  dialog: RefObject<HTMLDialogElement>;
  open: boolean;
  title: string;
  closeLabel: string;
  busy?: boolean;
  onClose: () => void;
  children: ComponentChildren;
}) {
  const heading = useId();
  useLayoutEffect(() => {
    if (open && dialog.current && !dialog.current.open)
      dialog.current.showModal();
  }, [open, dialog]);

  return (
    <dialog
      ref={dialog}
      class="delete-confirmation conversation-management-dialog room-avatar-dialog"
      {...lightDismissDialog(!busy)}
      aria-labelledby={heading}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <h1 id={heading}>{title}</h1>
      <form method="dialog" class="info-mobile-close-form">
        <button
          type="submit"
          class="info-mobile-close"
          aria-label={closeLabel}
          disabled={busy}
        >
          <PickerIcon name="close" />
        </button>
      </form>
      {open && children}
    </dialog>
  );
}
