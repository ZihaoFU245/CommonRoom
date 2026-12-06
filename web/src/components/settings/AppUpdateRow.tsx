import { useId, useRef, useState } from "preact/hooks";
import { focusControl } from "../../features/preferences/inputFocus.ts";
import { MessageActionMenu } from "../MessageActionMenu.tsx";
import { PickerIcon } from "../PickerIcon.tsx";
import { focusSettingsControl } from "./ScopePicker.tsx";

export function AppUpdateRow({
  ready,
  onDismiss,
  onRefresh,
}: {
  ready: boolean;
  onDismiss: () => void;
  onRefresh: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<{
    x: number;
    y: number;
    keyboard: boolean;
    alignToTrigger: true;
  }>();
  const close = () => setPosition(undefined);
  function open(keyboard: boolean) {
    const bounds = trigger.current?.getBoundingClientRect();
    if (bounds)
      setPosition({
        x: bounds.right,
        y: bounds.bottom,
        keyboard,
        alignToTrigger: true,
      });
  }
  return (
    <>
      <button
        class="conversation-settings-row profile-settings-row app-update-row"
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={Boolean(position)}
        aria-controls={position ? id : undefined}
        onMouseDown={focusSettingsControl}
        onClick={(event) => {
          if (position) close();
          else open(event.detail === 0);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" || event.isComposing) return;
          event.preventDefault();
          if (position)
            focusControl(document.getElementById(id)?.querySelector("button"), {
              preventScroll: true,
            });
          else open(true);
        }}
      >
        <span>{ready ? "Refresh to update" : "Preparing update…"}</span>
        <PickerIcon name="refresh" />
      </button>
      {position && (
        <MessageActionMenu
          id={id}
          label="Update actions"
          position={position}
          trigger={trigger}
          onClose={close}
          actions={[
            {
              label: "Reload",
              accessibleLabel: "Reload",
              disabled: !ready,
              icon: <PickerIcon name="refresh" />,
              run: onRefresh,
            },
            {
              label: "Dismiss",
              accessibleLabel: "Dismiss",
              disabled: false,
              icon: <PickerIcon name="close" />,
              run: onDismiss,
            },
          ]}
        />
      )}
    </>
  );
}
