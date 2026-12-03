import type { RefObject } from "preact";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import { api } from "../api/client.ts";
import type { LibraryItem } from "../api/library.ts";
import { errorMessage } from "../api/protocol.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { useChatRowMenu } from "../hooks/useChatRowMenu.ts";
import { useLibraryPage } from "../hooks/useLibraryPage.ts";
import { useMediaUploads } from "../hooks/useMediaUploads.ts";
import { useStickerRatio } from "../hooks/useStickerRatio.ts";
import { ConversationMediaViewer } from "./ConversationMediaViewer.tsx";
import { LibraryThumbnail } from "./LibraryThumbnail.tsx";
import { MessageActionMenu } from "./MessageActionMenu.tsx";
import { PickerIcon } from "./PickerIcon.tsx";

function reportStickerFailure(failure: unknown) {
  console.error("Profile sticker operation failed", failure);
}

function notifyStickerChange(mediaId: string) {
  window.dispatchEvent(
    new CustomEvent("commonroom-library-change", { detail: [mediaId] }),
  );
}

function ProfileStickerPreviewTile({ item }: { item: LibraryItem }) {
  const { ratio, measure } = useStickerRatio(item.media_id);
  const [ready, setReady] = useState(false);
  return (
    <li style={{ "--sticker-ratio": ratio }}>
      <span
        class={`profile-sticker-preview-tile${ready ? "" : " is-loading"}`}
        role="img"
        aria-label={item.filename}
      >
        <LibraryThumbnail
          item={item}
          onSize={measure}
          onReady={() => setReady(true)}
        />
      </span>
    </li>
  );
}

export function ProfileStickerPreview({ items }: { items: LibraryItem[] }) {
  const previews = items.filter((item) => item.available).slice(0, 5);
  if (!previews.length) return null;
  return (
    <ul
      class="conversation-media-strip profile-sticker-preview"
      role="list"
      aria-label="Owned sticker previews"
      tabIndex={0}
    >
      {previews.map((item) => (
        <ProfileStickerPreviewTile key={item.media_id} item={item} />
      ))}
    </ul>
  );
}

export function ProfileStickers({
  account,
  heading,
}: {
  account: string;
  heading: RefObject<HTMLHeadingElement>;
}) {
  const [after, setAfter] = useState("");
  const { page, error, refresh } = useLibraryPage("owned", {
    after,
    cacheScope: account,
    retainWhileRefreshing: true,
  });
  const uploads = useMediaUploads("@library");
  const { attachment, published } = uploads;
  const confirmation = useRef<HTMLDialogElement>(null);
  const [removing, setRemoving] = useState<LibraryItem>();
  const [preview, setPreview] = useState<LibraryItem>();
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [feedback, setFeedback] = useState("");
  const menuId = useId();
  const menu = useChatRowMenu(false, !pending && !uploads.busy && !removing, {
    touchHold: true,
  });
  const selected = page?.items.find(
    (item) => item.media_id === menu.menu?.view,
  );

  useEffect(() => {
    if (!attachment) return;
    published(attachment.media.media_id);
    setAfter("");
    notifyStickerChange(attachment.media.media_id);
    setFeedback(`Added ${attachment.media.filename}.`);
  }, [attachment, published]);
  useLayoutEffect(() => {
    if (removing && !confirmation.current?.open)
      confirmation.current?.showModal();
  }, [removing]);

  async function changeSticker(
    item: LibraryItem,
    action: "save" | "release_and_remove",
  ) {
    if (pending) return;
    setPending(true);
    setActionError("");
    setFeedback("");
    try {
      await api.libraryChange(
        item.media_id,
        action,
        undefined,
        action === "release_and_remove",
      );
      notifyStickerChange(item.media_id);
      if (action === "release_and_remove") {
        confirmation.current?.close();
        setFeedback(`Removed ${item.filename}.`);
      } else {
        setFeedback(`Saved ${item.filename} to the picker.`);
      }
      focusControl(heading.current, { preventScroll: true });
    } catch (failure) {
      setActionError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <div class="profile-stickers">
      <div class="profile-sticker-heading">
        {uploads.enabled && (
          <label class="profile-sticker-upload">
            <PickerIcon name="plus" />
            Add sticker
            <input
              type="file"
              class="visually-hidden"
              aria-label="Add sticker"
              accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
              disabled={uploads.busy || pending || !page || page.uploads_paused}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (!file) return;
                setFeedback("");
                uploads.start(file).catch(reportStickerFailure);
              }}
            />
          </label>
        )}
      </div>
      {page?.uploads_paused && uploads.enabled && (
        <p>Sticker uploads are paused.</p>
      )}
      {uploads.busy && (
        <p>
          <span role="status">{uploads.status}</span>{" "}
          <button type="button" onClick={uploads.cancel}>
            Cancel upload
          </button>
        </p>
      )}
      {uploads.error && (
        <p class="account-error" role="alert">
          {uploads.error}
        </p>
      )}
      {uploads.retry && (
        <button
          type="button"
          disabled={pending || !page || page.uploads_paused}
          onClick={() => {
            uploads.retry?.().catch(reportStickerFailure);
          }}
        >
          Retry upload
        </button>
      )}
      {feedback && <p role="status">{feedback}</p>}
      {error && (
        <p>
          <span role="alert">{error}</span>{" "}
          <button type="button" onClick={refresh}>
            Retry
          </button>
        </p>
      )}
      {!page && !error && <p role="status">Loading stickers…</p>}
      {page && (
        <>
          {page.items.length ? (
            <ul class="profile-sticker-grid" role="list">
              {page.items.map((item) => (
                <li key={item.media_id}>
                  <button
                    {...menu.rowEvents(item.media_id)}
                    class="profile-sticker-trigger"
                    type="button"
                    aria-label={
                      item.available
                        ? `Preview ${item.filename}`
                        : `${item.filename} unavailable`
                    }
                    aria-haspopup={item.available ? "dialog" : undefined}
                    aria-keyshortcuts="Shift+F10"
                    aria-disabled={pending || uploads.busy}
                    onClick={(event) => {
                      if (!item.available || pending || uploads.busy) return;
                      menu.close();
                      focusControl(event.currentTarget, {
                        preventScroll: true,
                      });
                      setPreview(item);
                    }}
                  >
                    <span class="profile-sticker-thumbnail">
                      {item.available ? (
                        <LibraryThumbnail item={item} />
                      ) : (
                        <span>Image unavailable</span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            !error && (
              <p>
                {after
                  ? "No more stickers."
                  : "You don’t own any stickers yet."}
              </p>
            )
          )}
          {(after || page.next_cursor) && (
            <div class="library-pagination">
              {after && (
                <button
                  type="button"
                  disabled={pending || uploads.busy}
                  onClick={() => setAfter("")}
                >
                  First page
                </button>
              )}
              {page.next_cursor && (
                <button
                  type="button"
                  disabled={pending || uploads.busy}
                  onClick={() => setAfter(page.next_cursor ?? "")}
                >
                  Next page
                </button>
              )}
            </div>
          )}
        </>
      )}
      {actionError && !removing && (
        <p class="account-error" role="alert">
          {actionError}
        </p>
      )}
      {preview && (
        <ConversationMediaViewer
          file={preview}
          onClose={() => setPreview(undefined)}
        />
      )}
      {menu.menu && selected && (
        <MessageActionMenu
          id={menuId}
          label={`Actions for ${selected.filename}`}
          className={menu.menu.position.touchHold ? "" : "chat-action-menu"}
          position={menu.menu.position}
          trigger={menu.trigger}
          onClose={menu.close}
          actions={[
            ...(!selected.saved && selected.available
              ? [
                  {
                    label: "Save to sticker picker",
                    accessibleLabel: `Save ${selected.filename} to sticker picker`,
                    icon: <PickerIcon name="plus" />,
                    disabled: pending,
                    run: () => {
                      changeSticker(selected, "save").catch(
                        reportStickerFailure,
                      );
                    },
                  },
                ]
              : []),
            {
              label: "Delete sticker",
              accessibleLabel: `Delete ${selected.filename}`,
              icon: <PickerIcon name="delete" />,
              destructive: true,
              disabled: pending,
              run: () => {
                focusControl(menu.trigger.current, { preventScroll: true });
                setActionError("");
                setRemoving(selected);
              },
            },
          ]}
        />
      )}
      <dialog
        ref={confirmation}
        class="delete-confirmation"
        aria-labelledby="profile-sticker-confirmation"
        onCancel={(event) => {
          if (pending) event.preventDefault();
        }}
        onClose={() => {
          setRemoving(undefined);
          setActionError("");
        }}
      >
        {removing && (
          <>
            <h2 id="profile-sticker-confirmation">
              Remove “{removing.filename}”?
            </h2>
            <p>
              This releases your ownership and removes the sticker from your
              picker. If you’re the last owner, it will expire after seven days.
            </p>
            {actionError && (
              <p class="account-error" role="alert">
                {actionError}
              </p>
            )}
            <form method="dialog" class="delete-confirmation-actions">
              <button type="submit" disabled={pending} autoFocus>
                Cancel
              </button>
              <button
                type="button"
                class="confirm-exit"
                disabled={pending}
                onClick={() => {
                  changeSticker(removing, "release_and_remove").catch(
                    reportStickerFailure,
                  );
                }}
              >
                Remove sticker
              </button>
            </form>
          </>
        )}
      </dialog>
    </div>
  );
}
