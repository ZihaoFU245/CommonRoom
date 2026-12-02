import { focusControl } from "../features/preferences/inputFocus.ts";
import { ConversationAvatar } from "./ConversationAvatar.tsx";
import { controlMotion } from "../features/preferences/motion.ts";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { useChatRowMenu } from "../hooks/useChatRowMenu.ts";
import { AvatarUploadDialog } from "./AvatarUploadDialog.tsx";
import { MessageActionMenu } from "./MessageActionMenu.tsx";
import { PickerIcon } from "./PickerIcon.tsx";
import autoAnimate from "@formkit/auto-animate";
import type { Room, Snapshot } from "../api/protocol.ts";
import { saveErrorMessage } from "../features/preferences/saveFeedback.ts";
import { api } from "../api/client.ts";
import { uploadFile } from "../api/media.ts";
import { randomUuid } from "../api/randomUuid.ts";
import {
  AVATAR_SIZE,
  cropSquare,
  encodeAvatar,
} from "../features/preferences/avatar.ts";

export function AvatarSettings({
  state,
  label,
  room,
  onUploaded,
}:
  | { state: Snapshot; label?: string; room?: never; onUploaded?: never }
  | {
      state?: never;
      label?: never;
      room: Room;
      onUploaded: (path: string) => void;
    }) {
  const isProfile = state !== undefined;
  const [uploadOpen, setUploadOpen] = useState(false);
  const [urlMode, setUrlMode] = useState(false);
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [image, setImage] = useState<HTMLCanvasElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(50);
  const [y, setY] = useState(50);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [failed, setFailed] = useState(false);
  const [preview, setPreview] = useState<string>();
  const [avatarVersion, setAvatarVersion] = useState(0);
  const [committed, setCommitted] = useState<{
    path: string | undefined;
    previous: string | undefined;
  }>();
  const uploadDialog = useRef<HTMLDialogElement>(null);
  const menuId = useId();
  const menu = useChatRowMenu(false, isProfile && !busy);
  const avatarButton = useRef<HTMLButtonElement>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (urlMode) focusControl(urlInput.current);
  }, [urlMode]);
  const currentAvatar = state ? state.avatars?.[state.username] : room.avatar;
  useEffect(() => {
    if (committed && currentAvatar !== committed.previous)
      setCommitted(undefined);
  }, [currentAvatar, committed]);
  const displayed =
    committed && currentAvatar === committed.previous
      ? committed.path
      : currentAvatar;
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const animatedSettings = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const controller = useRef(new AbortController());
  useEffect(() => {
    if (!animatedSettings.current) return;
    const animation = autoAnimate(animatedSettings.current, controlMotion);
    return () => animation.destroy?.();
  }, []);
  useEffect(() => () => controller.current.abort(), []);
  useEffect(() => {
    if (!file) return;
    const source = URL.createObjectURL(file);
    const decoded = new Image();
    decoded.onload = () => {
      if (decoded.naturalWidth * decoded.naturalHeight > 40_000_000) {
        setFeedback("Choose an image smaller than 40 megapixels.");
        setFile(null);
        return;
      }
      const working = document.createElement("canvas");
      const scale = Math.min(
        1,
        2160 / Math.max(decoded.naturalWidth, decoded.naturalHeight),
      );
      working.width = Math.max(1, Math.round(decoded.naturalWidth * scale));
      working.height = Math.max(1, Math.round(decoded.naturalHeight * scale));
      const context = working.getContext("2d");
      if (!context) {
        setFeedback("Unable to resize image.");
        setFile(null);
        return;
      }
      context.drawImage(decoded, 0, 0, working.width, working.height);
      decoded.onload = null;
      decoded.onerror = null;
      decoded.src = "";
      URL.revokeObjectURL(source);
      setImage(working);
      setZoom(1);
      setX(50);
      setY(50);
      if (isProfile) setUploadOpen(true);
    };
    decoded.onerror = () => {
      setFeedback("Unable to read this image.");
      setFile(null);
    };
    decoded.src = source;
    return () => {
      decoded.onload = null;
      decoded.onerror = null;
      decoded.src = "";
      URL.revokeObjectURL(source);
    };
  }, [file, isProfile]);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!image || !context) return;
    const frame = requestAnimationFrame(() => {
      const crop = cropSquare(image.width, image.height, zoom, x, y);
      context.clearRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
      context.drawImage(
        image,
        crop.x,
        crop.y,
        crop.size,
        crop.size,
        0,
        0,
        AVATAR_SIZE,
        AVATAR_SIZE,
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [image, zoom, x, y]);
  function run(work: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setFeedback("Updating avatar…");
    work()
      .then(() => {
        setFeedback("Avatar updated.");
      })
      .catch((error: unknown) => {
        setPreview(undefined);
        const cancelled = error instanceof Error && error.name === "AbortError";
        setFailed(!cancelled);
        setFeedback(cancelled ? "Upload cancelled." : saveErrorMessage(error));
      })
      .finally(() => {
        setBusy(false);
        setUploading(false);
        if (!uploadOpen) focusControl(avatarButton.current);
      });
  }
  async function upload() {
    setUploading(true);
    const signal = controller.current.signal;
    const element = canvas.current;
    if (!element || !image) throw new Error("Choose an image first.");
    // Draw synchronously too: confirmation may precede the pending preview frame.
    const crop = cropSquare(image.width, image.height, zoom, x, y);
    const context = element.getContext("2d");
    if (!context) throw new Error("Unable to crop image.");
    context.clearRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
    context.drawImage(
      image,
      crop.x,
      crop.y,
      crop.size,
      crop.size,
      0,
      0,
      AVATAR_SIZE,
      AVATAR_SIZE,
    );
    const blob = await encodeAvatar(element);
    signal.throwIfAborted();
    if (state) setPreview(URL.createObjectURL(blob));
    const uploadId = randomUuid();
    let allocated = false;
    try {
      const ticket = await api.allocateAvatar(
        blob.size,
        signal,
        uploadId,
        room?.id,
      );
      allocated = true;
      await uploadFile(
        ticket,
        new File(
          [blob],
          blob.type === "image/webp" ? "avatar.webp" : "avatar.png",
          { type: blob.type },
        ),
        signal,
      );
      const complete = await api.completeAvatar(
        ticket.media_id,
        signal,
        room?.id,
      );
      if (onUploaded) {
        if (!signal.aborted) onUploaded(complete.path);
        return;
      }
      setCommitted({ path: complete.path, previous: currentAvatar });
      setPreview(undefined);
      setFile(null);
      setImage(null);
      uploadDialog.current?.close();
    } catch (error) {
      setPreview(undefined);
      // A failed optimistic frame must not survive if the previous URL also fails.
      setAvatarVersion((version) => version + 1);
      // Recover a lost allocation response with the same ID before abandoning.
      // A replay cannot reserve another slot, even when the first request is late.
      if (!allocated)
        await api
          .allocateAvatar(
            blob.size,
            new AbortController().signal,
            uploadId,
            room?.id,
          )
          .catch(() => {});
      await api.abandonMedia(uploadId).catch(() => {});
      signal.throwIfAborted();
      throw error;
    }
  }
  const feedbackMessage = feedback && (
    <p
      class={failed ? "account-error" : "account-summary"}
      role={failed ? "alert" : "status"}
    >
      {feedback}
    </p>
  );
  const uploadControls = (
    <>
      {feedbackMessage}
      {busy && uploading && (
        <button
          type="button"
          onClick={() => {
            controller.current.abort();
            controller.current = new AbortController();
          }}
        >
          Cancel upload
        </button>
      )}
      {room && !file && !busy && (
        <div class="avatar-menu">
          <button type="button" onClick={() => input.current?.click()}>
            Choose image
          </button>
          <p class="account-summary">PNG, JPEG or WebP up to 20 MiB.</p>
        </div>
      )}
      {file && (
        <div class="avatar-crop">
          <p>
            Position and zoom your image. The circle shows what everyone will
            see.
          </p>
          <canvas
            ref={canvas}
            width={AVATAR_SIZE}
            height={AVATAR_SIZE}
            aria-label="Circular avatar crop preview"
          />
          {(
            [
              ["Zoom", zoom, 1, 3, 0.01, setZoom],
              ["Horizontal position", x, 0, 100, 1, setX],
              ["Vertical position", y, 0, 100, 1, setY],
            ] as const
          ).map(([label, value, min, max, step, set]) => (
            <label key={label}>
              {label}
              <input
                type="range"
                aria-label={label}
                min={min}
                max={max}
                step={step}
                value={value}
                disabled={busy || !image}
                onInput={(event) => set(Number(event.currentTarget.value))}
              />
            </label>
          ))}
          <button
            type="button"
            disabled={busy || !image}
            onClick={() => run(upload)}
          >
            {busy ? "Uploading…" : "Confirm and upload"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (isProfile) uploadDialog.current?.close();
              else {
                setFile(null);
                setImage(null);
              }
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </>
  );
  return (
    <>
      <div class="avatar-settings" ref={animatedSettings}>
        {state && (
          <div class="profile-avatar-edit">
            <ConversationAvatar
              key={avatarVersion}
              name={state.username}
              label={label ?? state.username}
              url={displayed}
              {...(preview ? { preview } : {})}
            />
            <button
              type="button"
              class="conversation-appearance-action conversation-pen"
              aria-label="Change avatar"
              aria-haspopup="menu"
              aria-expanded={!!menu.menu}
              aria-controls={menu.menu ? menuId : undefined}
              ref={avatarButton}
              aria-busy={busy}
              onClick={(event) =>
                menu.openFromButton(
                  "avatar",
                  event.currentTarget,
                  !event.detail,
                )
              }
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" || menu.menu) return;
                event.preventDefault();
                menu.openFromButton("avatar", event.currentTarget, true);
              }}
            />
          </div>
        )}
        {state && !uploadOpen && feedbackMessage}
        {menu.menu && (
          <MessageActionMenu
            className="chat-action-menu"
            id={menuId}
            label="Avatar actions"
            position={menu.menu.position}
            trigger={menu.trigger}
            onClose={menu.close}
            actions={[
              {
                label: "Upload",
                accessibleLabel: "Upload",
                icon: <PickerIcon name="upload" />,
                disabled: false,
                run: () => {
                  focusControl(avatarButton.current, { preventScroll: true });
                  setUrlMode(false);
                  input.current?.click();
                },
              },
              {
                label: "Set",
                accessibleLabel: "Set avatar URL",
                icon: <PickerIcon name="image" />,
                disabled: false,
                run: () => {
                  setFeedback("");
                  setUrlMode(true);
                },
              },
              {
                label: "Remove",
                accessibleLabel: "Remove",
                icon: <PickerIcon name="delete" />,
                disabled: !displayed,
                destructive: true,
                run: () =>
                  run(async () => {
                    await api.setAvatar(null);
                    setCommitted({ path: undefined, previous: currentAvatar });
                    setPreview(undefined);
                    setUrlMode(false);
                  }),
              },
            ]}
          />
        )}
        {urlMode && (
          <form
            class="account-form"
            onSubmit={(event) => {
              event.preventDefault();
              const value = url.trim();
              run(async () => {
                await api.setAvatar(value);
                setCommitted({ path: value, previous: currentAvatar });
                setPreview(undefined);
                setUrlMode(false);
              });
            }}
          >
            <label for="avatar-url">Avatar image URL</label>
            <p class="account-summary">
              External hosts receive viewers’ IP addresses and may serve large
              images. Viewers must enable external avatars in Security. Upload
              an image for everyone to see it by default.
            </p>
            <input
              id="avatar-url"
              ref={urlInput}
              type="url"
              placeholder="https://…"
              required
              value={url}
              onInput={(event) => setUrl(event.currentTarget.value)}
              disabled={busy}
            />
            <button type="submit" disabled={busy}>
              Set avatar
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setUrlMode(false);
                focusControl(avatarButton.current);
              }}
            >
              Cancel
            </button>
          </form>
        )}
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          hidden
          onChange={(event) => {
            const selected = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!selected) return;
            setFeedback("");
            setFailed(false);
            if (
              !["image/png", "image/jpeg", "image/webp"].includes(
                selected.type,
              ) ||
              selected.size > 20 * 1024 * 1024
            ) {
              setFeedback("Choose a PNG, JPEG or WebP image up to 20 MiB.");
              return;
            }
            setImage(null);
            setFile(selected);
          }}
        />
        {room && uploadControls}
      </div>
      {isProfile && (
        <AvatarUploadDialog
          dialog={uploadDialog}
          open={uploadOpen}
          title="Upload avatar"
          closeLabel="Close avatar upload"
          busy={busy}
          onClose={() => {
            setUploadOpen(false);
            setFile(null);
            setImage(null);
            focusControl(avatarButton.current, { preventScroll: true });
          }}
        >
          {uploadControls}
        </AvatarUploadDialog>
      )}
    </>
  );
}
