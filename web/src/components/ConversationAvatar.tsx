import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Avatar } from "./Avatar.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

export function ConversationAvatar({
  name,
  label,
  url,
}: {
  name: string;
  label: string;
  url: string | undefined;
}) {
  const [photo, setPhoto] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (photo && !dialog.current?.open) dialog.current?.showModal();
  }, [photo]);

  return (
    <>
      <div class="conversation-info-avatar conversation-info-peer-avatar">
        <span aria-hidden="true">{Array.from(label)[0]?.toUpperCase()}</span>
        <button
          type="button"
          aria-label={`Enlarge ${label}'s avatar`}
          aria-haspopup="dialog"
          onClick={(event) =>
            setPhoto(
              event.currentTarget.querySelector<HTMLImageElement>(
                "img:not([hidden])",
              )?.currentSrc,
            )
          }
        >
          <Avatar url={url} name={name} large />
        </button>
      </div>
      <dialog
        ref={dialog}
        {...{ closedby: "any" }}
        class="conversation-avatar-dialog"
        aria-label={`${label}'s avatar`}
        onClose={() => setPhoto(undefined)}
        onClick={(event) => {
          const element = event.currentTarget;
          if (
            "closedBy" in HTMLDialogElement.prototype ||
            event.target !== element
          )
            return;
          const box = element.getBoundingClientRect();
          if (
            event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom
          )
            element.close();
        }}
      >
        {photo && (
          <img
            src={photo}
            alt={`${label}'s avatar`}
            referrerPolicy="no-referrer"
          />
        )}
        <form method="dialog">
          <button type="submit" aria-label="Close avatar preview">
            <PickerIcon name="close" />
          </button>
        </form>
      </dialog>
    </>
  );
}
