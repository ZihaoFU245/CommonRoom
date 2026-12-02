import type { JSX } from "preact";

export function lightDismissDialog(
  enabled = true,
): Pick<JSX.DialogHTMLAttributes<HTMLDialogElement>, "closedby" | "onClick"> {
  return {
    closedby: enabled ? "any" : "closerequest",
    onClick: enabled ? dismissBackdrop : undefined,
  };
}

function dismissBackdrop(event: JSX.TargetedMouseEvent<HTMLDialogElement>) {
  const dialog = event.currentTarget;
  if ("closedBy" in HTMLDialogElement.prototype || event.target !== dialog)
    return;
  const { left, right, top, bottom } = dialog.getBoundingClientRect();
  if (
    event.clientX < left ||
    event.clientX > right ||
    event.clientY < top ||
    event.clientY > bottom
  )
    dialog.close();
}
