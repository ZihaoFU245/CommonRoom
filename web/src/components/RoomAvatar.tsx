import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import type { Room } from "../api/protocol.ts";
import type { JSX } from "preact";
import { api } from "../api/client.ts";
import cameraAdd from "../assets/camera-add.svg";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { useChatRowMenu } from "../hooks/useChatRowMenu.ts";
import { Avatar } from "./Avatar.tsx";
import { AvatarSettings } from "./AvatarSettings.tsx";
import { AvatarUploadDialog } from "./AvatarUploadDialog.tsx";
import { AvatarPhotoDialog } from "./ConversationAvatar.tsx";
import { MessageActionMenu } from "./MessageActionMenu.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

export function RoomAvatar({ room, title }: { room: Room; title: string }) {
  const canEdit = room.permissions.includes("w:room.avatar");
  const dialog = useRef<HTMLDialogElement>(null);
  const removeDialog = useRef<HTMLDialogElement>(null);
  const permissionDialog = useRef<HTMLDialogElement>(null);
  const removalTarget = useRef<string>();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [photo, setPhoto] = useState<string>();
  const [committed, setCommitted] = useState<{
    previous: string | undefined;
    path: string | undefined;
  }>();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  const removeHeading = useId();
  const permissionHeading = useId();
  const permissionDescription = useId();
  const menuId = useId();
  const menu = useChatRowMenu<HTMLElement>(false, !removing, {
    touchHold: true,
  });
  const activeMenu = menu.menu?.view === room.id ? menu.menu : undefined;
  const rowEvents = menu.rowEvents(room.id);
  const avatar =
    committed && room.avatar === committed.previous
      ? committed.path
      : room.avatar;
  useEffect(() => {
    if (committed && room.avatar !== committed.previous)
      setCommitted(undefined);
  }, [room.avatar, committed]);
  useLayoutEffect(() => {
    if (!canEdit && uploadOpen) setUploadOpen(false);
  }, [uploadOpen, canEdit]);

  const placeholder = (
    <span
      class="conversation-room-camera"
      aria-hidden="true"
      style={{ maskImage: `url("${cameraAdd}")` }}
    />
  );
  function beginEdit(element: HTMLElement | null) {
    focusControl(element, { preventScroll: true });
    if (canEdit) return true;
    permissionDialog.current?.showModal();
    return false;
  }
  function openUpload(element: HTMLElement | null) {
    if (!beginEdit(element)) return;
    setError("");
    setUploadOpen(true);
  }
  function activate(element: HTMLElement) {
    if (removing) return;
    menu.close();
    if (element instanceof HTMLImageElement && element.currentSrc) {
      focusControl(element, { preventScroll: true });
      setPhoto(element.currentSrc);
    } else openUpload(element);
  }
  const trigger = {
    ...rowEvents,
    class: "room-avatar-trigger",
    role: "button" as const,
    tabIndex: 0,
    title: "Right-click or press and hold for avatar actions",
    "aria-haspopup": "dialog" as const,
    "aria-keyshortcuts": "Shift+F10",
    "aria-busy": removing,
    onClick: (event: JSX.TargetedMouseEvent<HTMLElement>) =>
      activate(event.currentTarget),
    onKeyDown: (event: JSX.TargetedKeyboardEvent<HTMLElement>) => {
      rowEvents.onKeyDown(event);
      if (
        event.defaultPrevented ||
        (event.key !== "Enter" && event.key !== " ")
      )
        return;
      event.preventDefault();
      if (!event.repeat) activate(event.currentTarget);
    },
  };
  async function remove() {
    if (!avatar || removing) return;
    setError("");
    setRemoving(true);
    try {
      await api.updateRoom(room.id, { action: "remove_avatar", avatar });
      setCommitted({ previous: room.avatar, path: undefined });
    } finally {
      setRemoving(false);
    }
  }

  return (
    <>
      <div class="room-avatar-control">
        <div class="room-avatar-image">
          <Avatar
            url={avatar}
            name={room.name}
            large
            decorative={false}
            imageInteraction={{
              ...trigger,
              "aria-label": "Enlarge room avatar",
              draggable: false,
            }}
            fallbackContent={
              <span
                {...trigger}
                aria-label="Upload room avatar"
                class="conversation-info-avatar room-avatar-trigger"
              >
                {placeholder}
              </span>
            }
          />
        </div>
      </div>
      {error && (
        <p class="account-error" role="alert">
          {error}
        </p>
      )}
      {activeMenu && (
        <MessageActionMenu
          className={activeMenu.position.touchHold ? "" : "chat-action-menu"}
          id={menuId}
          label="Room avatar actions"
          position={activeMenu.position}
          trigger={menu.trigger}
          onClose={menu.close}
          actions={[
            {
              label: "Upload",
              accessibleLabel: "Upload",
              icon: <PickerIcon name="upload" />,
              disabled: false,
              run: () => openUpload(menu.trigger.current),
            },
            ...(avatar
              ? [
                  {
                    label: "Remove",
                    accessibleLabel: "Remove",
                    icon: <PickerIcon name="delete" />,
                    disabled: removing,
                    destructive: true,
                    run: () => {
                      if (!beginEdit(menu.trigger.current)) return;
                      removalTarget.current = avatar;
                      removeDialog.current?.showModal();
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
      <AvatarPhotoDialog
        photo={photo}
        label={title}
        onClose={() => setPhoto(undefined)}
      />
      <dialog
        ref={permissionDialog}
        class="delete-confirmation conversation-management-dialog"
        {...lightDismissDialog()}
        aria-labelledby={permissionHeading}
        aria-describedby={permissionDescription}
      >
        <h2 id={permissionHeading}>Permission required</h2>
        <p id={permissionDescription}>
          Changing the room avatar requires <code>w:room.avatar</code>.
        </p>
        <form method="dialog" class="delete-confirmation-actions">
          <button type="submit" autoFocus>
            OK
          </button>
        </form>
      </dialog>
      {canEdit && (
        <dialog
          ref={removeDialog}
          class="delete-confirmation"
          {...lightDismissDialog()}
          aria-labelledby={removeHeading}
          onClose={({ currentTarget }) => {
            const confirmed = currentTarget.returnValue === "remove";
            currentTarget.returnValue = "";
            const target = removalTarget.current;
            removalTarget.current = undefined;
            if (confirmed && target === avatar)
              remove().catch((failure: unknown) =>
                setError(saveErrorMessage(failure)),
              );
          }}
        >
          <h2 id={removeHeading}>Remove room avatar?</h2>
          <form method="dialog" class="delete-confirmation-actions">
            <button type="submit" value="cancel" autoFocus>
              Cancel
            </button>
            <button type="submit" value="remove" class="confirm-delete">
              Remove
            </button>
          </form>
        </dialog>
      )}
      {canEdit && (
        <AvatarUploadDialog
          dialog={dialog}
          open={uploadOpen}
          title="Upload room avatar"
          closeLabel="Close room avatar upload"
          onClose={() => setUploadOpen(false)}
        >
          <AvatarSettings
            room={room}
            onUploaded={(path) => {
              setCommitted({ previous: room.avatar, path });
              dialog.current?.close();
            }}
          />
        </AvatarUploadDialog>
      )}
    </>
  );
}
