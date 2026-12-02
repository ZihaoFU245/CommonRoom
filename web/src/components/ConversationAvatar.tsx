import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { Avatar } from "./Avatar.tsx";
import { PickerIcon } from "./PickerIcon.tsx";
import { lightDismissDialog } from "../features/preferences/lightDismissDialog.ts";

export function ConversationAvatar({
  name,
  label,
  url,
  placeholder,
  preview,
}: {
  name: string;
  label: string;
  url: string | undefined;
  placeholder?: ComponentChildren;
  preview?: string;
}) {
  const [photo, setPhoto] = useState<string>();

  return (
    <>
      <div class="conversation-info-avatar conversation-info-peer-avatar">
        {placeholder ?? (
          <span aria-hidden="true">{Array.from(label)[0]?.toUpperCase()}</span>
        )}
        <Avatar
          url={url}
          {...(preview ? { preview } : {})}
          name={name}
          large
          decorative={false}
          imageInteraction={{
            role: "button",
            tabIndex: 0,
            "aria-label": `Enlarge ${label}'s avatar`,
            "aria-haspopup": "dialog",
            onClick: (event) => setPhoto(event.currentTarget.currentSrc),
            onKeyDown: (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              if (!event.repeat) setPhoto(event.currentTarget.currentSrc);
            },
          }}
        />
      </div>
      <AvatarPhotoDialog
        photo={photo}
        label={label}
        onClose={() => setPhoto(undefined)}
      />
    </>
  );
}

export function AvatarPhotoDialog({
  photo,
  label,
  onClose,
}: {
  photo: string | undefined;
  label: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (photo && !dialog.current?.open) dialog.current?.showModal();
  }, [photo]);
  return (
    <dialog
      ref={dialog}
      {...lightDismissDialog()}
      class="conversation-avatar-dialog"
      aria-label={`${label}'s avatar`}
      onClose={onClose}
    >
      {photo && (
        <img
          src={photo}
          alt={`${label}'s avatar`}
          referrerPolicy="no-referrer"
        />
      )}
      <form method="dialog" class="info-mobile-close-form">
        <button
          type="submit"
          class="info-mobile-close"
          aria-label="Close avatar preview"
        >
          <PickerIcon name="close" />
        </button>
      </form>
    </dialog>
  );
}
