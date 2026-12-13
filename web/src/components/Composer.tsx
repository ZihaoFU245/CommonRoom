import fileIcon from "../assets/file-plus-alt-svgrepo-com.svg?no-inline";
import { useFileDrop } from "../hooks/useFileDrop.ts";
import type { SelectionReply } from "../features/conversation/selectionReply.ts";
import type { ReplyTarget } from "../features/conversation/submission.ts";
import type { Hint } from "../features/conversation/completion.ts";
import { clientMetricClock } from "../api/clientMetrics.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { ComposerAttachmentPreview } from "./ComposerAttachmentPreview.tsx";
import { DisplayName } from "./DisplayName.tsx";
import type { Attachment } from "../hooks/useMediaUploads.ts";
import type { JSX, RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CompletedMedia } from "../api/media.ts";
import { PickerIcon } from "./PickerIcon.tsx";
import { lazy, Suspense } from "preact/compat";
const LibraryPicker = lazy(() =>
  import("./LibraryPicker.tsx").then((module) => ({
    default: module.LibraryPicker,
  })),
);
import {
  canAttachFile,
  clipboardAttachment,
} from "../features/conversation/attachments.ts";
import { hasMessageContent } from "../features/conversation/messageContent.ts";
import { useCompositionGuard } from "../hooks/useCompositionGuard.ts";
// The upload hook presents request failures. Only unexpected action failures
// reach this event boundary.
function reportUploadFailure(error: unknown) {
  console.error("Attachment upload failed", error);
}
interface Props {
  account?: string;
  mediaUpload?: {
    enabled: boolean;
    maxSize: number;
    attachment: Attachment | null;
    busy: boolean;
    status: string;
    error: string;
    start: (file: File) => Promise<void>;
    cancel: () => void;
    retry: (() => Promise<void>) | undefined;
    select?: (media: CompletedMedia) => void;
  };
  minimumComposerHeight: number;
  actualComposerHeight: number;
  hints: Hint[];
  activeHint: number;
  replyTarget: ReplyTarget | null;
  selectionReplies?: readonly SelectionReply[] | undefined;
  activeReply?: SelectionReply | undefined;
  cancelSelectionEdit?: () => void;
  editSelectionReply?: (reply: SelectionReply) => void;
  removeSelectionReply?: (key: number) => void;
  input: RefObject<HTMLTextAreaElement>;
  alwaysSendWithEnter: boolean;
  draft: string;
  commandDraft?: boolean;
  pending: boolean;
  canWrite: boolean;
  startResize: JSX.PointerEventHandler<HTMLDivElement>;
  moveResize: JSX.PointerEventHandler<HTMLDivElement>;
  endResize: () => void;
  resizeComposer: (height: number) => void;
  acceptHint: (hint: Hint) => void;
  cancelReply: () => void;
  send: JSX.SubmitEventHandler<HTMLFormElement>;
  edit: (value: string) => void;
  keydown: JSX.KeyboardEventHandler<HTMLTextAreaElement>;
  selectCaret: () => void;
}
export function Composer({
  account,
  mediaUpload,
  minimumComposerHeight,
  actualComposerHeight,
  hints,
  activeHint,
  replyTarget,
  selectionReplies,
  activeReply,
  cancelSelectionEdit,
  editSelectionReply,
  removeSelectionReply,
  input,
  alwaysSendWithEnter,
  draft,
  commandDraft = draft.trimStart().startsWith("/"),
  pending,
  canWrite,
  startResize,
  moveResize,
  endResize,
  resizeComposer,
  acceptHint,
  cancelReply,
  send,
  edit,
  keydown,
  selectCaret,
}: Props) {
  const hasSelectionReplies = Boolean(selectionReplies?.length);
  const stagedReplies = selectionReplies?.filter(
    ({ key }) => key !== activeReply?.key,
  );
  const editingKey = activeReply?.key;
  useLayoutEffect(() => {
    const field = input.current;
    if (editingKey === undefined || document.activeElement !== field || !field)
      return;
    field.setSelectionRange(field.value.length, field.value.length);
  }, [editingKey, input]);
  const hintList = useRef<HTMLUListElement>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryOpenedAt = useRef<number>();
  const [libraryClosing, setLibraryClosing] = useState(false);
  const libraryButton = useRef<HTMLButtonElement>(null);
  const composition = useCompositionGuard(keydown);
  const attachmentId = mediaUpload?.attachment?.media.media_id;
  useEffect(() => {
    if (attachmentId && canWrite && !libraryOpen)
      focusControl(input.current, { preventScroll: true });
  }, [attachmentId, canWrite, libraryOpen, input]);
  useEffect(() => {
    hintList.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [activeHint, hints.length]);
  const attachVisible = !!mediaUpload?.enabled && canWrite && !activeReply;
  const attachAllowed =
    !!mediaUpload &&
    !activeReply &&
    canAttachFile({
      enabled: mediaUpload.enabled,
      canWrite,
      pending,
      uploading: mediaUpload.busy,
      attached: !!mediaUpload.attachment,
      draft,
    });
  function attach(file: File) {
    focusControl(input.current, { preventScroll: true });
    mediaUpload?.start(file).catch(reportUploadFailure);
  }
  const dropHint = useFileDrop(input, attachAllowed, attach);
  // A pasted image becomes the attachment the file picker would produce.
  function paste(event: JSX.TargetedClipboardEvent<HTMLTextAreaElement>) {
    if (!mediaUpload || !attachAllowed) return;
    const file = clipboardAttachment(event.clipboardData);
    if (!file) return;
    event.preventDefault();
    mediaUpload.start(file).catch(reportUploadFailure);
  }
  return (
    <div class="composer-area">
      {dropHint && (
        <div class="file-drop-hint" role="status">
          <img class="file-plus-icon" src={fileIcon} alt="" draggable={false} />
          {dropHint}
        </div>
      )}
      <div
        class="composer-resize"
        role="separator"
        tabIndex={0}
        aria-label="Resize message input"
        aria-orientation="horizontal"
        aria-valuemin={minimumComposerHeight}
        aria-valuemax={Math.floor(Math.min(240, window.innerHeight * 0.4))}
        aria-valuenow={actualComposerHeight}
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
        onLostPointerCapture={endResize}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            resizeComposer(
              event.key === "Home"
                ? minimumComposerHeight
                : event.key === "End"
                  ? 240
                  : actualComposerHeight + (event.key === "ArrowUp" ? 16 : -16),
            );
          }
        }}
      >
        <span />
      </div>
      {hints.length > 0 && (
        <ul
          class="command-hints"
          ref={hintList}
          id="command-hints"
          role="listbox"
          aria-label="Command suggestions"
        >
          {hints.map((hint, index) => (
            <li
              id={`hint-${index}`}
              key={hint.label}
              role="option"
              aria-selected={index === activeHint}
            >
              <button
                type="button"
                tabIndex={-1}
                class={index === activeHint ? "active" : ""}
                title={hint.description || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => acceptHint(hint)}
                disabled={!hint.value}
              >
                <code>{hint.label}</code>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!!stagedReplies?.length && (
        <div
          class="selection-reply-drafts"
          role="group"
          aria-label="Replies to send"
        >
          {stagedReplies.map((reply, index) => (
            <div class="reply-composer selection-reply-draft" key={reply.key}>
              <div>
                <strong>
                  <DisplayName name={reply.quote.from} />
                </strong>
                <p dir="auto">{reply.quote.text}</p>
                <p class="selection-reply-answer" dir="auto">
                  {reply.ready ? reply.answer : "Finish this reply"}
                </p>
              </div>
              <button
                type="button"
                disabled={!canWrite || pending}
                aria-label={`Edit reply ${index + 1} to ${reply.quote.from}`}
                onClick={() => editSelectionReply?.(reply)}
              >
                <span class="selection-reply-pen" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={pending}
                aria-label={`Remove reply ${index + 1} to ${reply.quote.from}`}
                onClick={(event) => {
                  const row = event.currentTarget.parentElement;
                  const neighbor =
                    row?.nextElementSibling ?? row?.previousElementSibling;
                  focusControl(
                    neighbor?.querySelector("button") ?? input.current,
                    { preventScroll: true },
                  );
                  if (
                    !neighbor &&
                    document.activeElement === event.currentTarget
                  )
                    focusControl(
                      event.currentTarget
                        .closest(".composer-area")
                        ?.querySelector(".composer-resize"),
                      { preventScroll: true },
                    );
                  removeSelectionReply?.(reply.key);
                }}
              >
                <CancelReplyIcon />
              </button>
            </div>
          ))}
        </div>
      )}
      {(activeReply?.quote ?? replyTarget) && (
        <ReplyComposerPreview
          key={editingKey ?? "whole"}
          reply={activeReply?.quote ?? replyTarget}
          cancel={activeReply ? cancelSelectionEdit : cancelReply}
        />
      )}
      {mediaUpload && (mediaUpload.status || mediaUpload.error) && (
        <div class="media-upload-status" role="status">
          <span>{mediaUpload.error || mediaUpload.status}</span>
          {mediaUpload.busy && (
            <button type="button" onClick={mediaUpload.cancel}>
              Cancel upload
            </button>
          )}
          {mediaUpload.retry && (
            <button
              type="button"
              onClick={() => {
                mediaUpload.retry?.().catch(reportUploadFailure);
              }}
            >
              Retry upload
            </button>
          )}
        </div>
      )}
      {mediaUpload?.attachment && (
        <div class="composer-attachment">
          <ComposerAttachmentPreview attachment={mediaUpload.attachment} />
          <span>
            {mediaUpload.attachment.media.filename}
            <small>
              {mediaUpload.attachment.media.size.toLocaleString()} bytes
            </small>
          </span>
          <button
            type="button"
            disabled={pending}
            onClick={mediaUpload.cancel}
            aria-label="Remove attachment"
          >
            Remove
          </button>
        </div>
      )}
      <form class="composer" onSubmit={send}>
        <div class="composer-input">
          {mediaUpload && attachVisible && (
            <label
              class="attach-button"
              title={`Attach a file (up to ${mediaUpload.maxSize.toLocaleString()} bytes)`}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              <input
                type="file"
                aria-label="Attach a file"
                disabled={!attachAllowed}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) attach(file);
                }}
              />
            </label>
          )}
          {canWrite && !pending && (
            <button
              ref={libraryButton}
              type="button"
              class="attach-button"
              aria-label="Open media library"
              aria-haspopup="dialog"
              aria-expanded={libraryOpen && !libraryClosing}
              onClick={() => {
                if (libraryOpen) setLibraryClosing((value) => !value);
                else {
                  libraryOpenedAt.current = clientMetricClock();
                  setLibraryOpen(true);
                }
              }}
            >
              <PickerIcon name="sticker" />
            </button>
          )}
          <textarea
            name="message"
            ref={input}
            enterkeyhint={
              activeReply ? "done" : alwaysSendWithEnter ? "send" : "enter"
            }
            dir="auto"
            rows={1}
            style={{ height: `${actualComposerHeight}px` }}
            aria-label={
              activeReply
                ? "Reply to selected text"
                : hasSelectionReplies && !commandDraft
                  ? "Note or command"
                  : "Message or command"
            }
            aria-autocomplete={activeReply ? undefined : "list"}
            aria-controls={hints.length ? "command-hints" : undefined}
            aria-activedescendant={
              hints.length ? `hint-${activeHint}` : undefined
            }
            placeholder={
              activeReply
                ? "Write a reply"
                : hasSelectionReplies && !commandDraft
                  ? "Add a note or command"
                  : canWrite
                    ? "Message or command"
                    : "Enter a command"
            }
            value={draft}
            onInput={(event) => edit(event.currentTarget.value)}
            onPaste={paste}
            {...composition}
            onSelect={selectCaret}
            onClick={selectCaret}
            onKeyUp={selectCaret}
          />
          <button
            class="send-button"
            type="submit"
            disabled={
              activeReply
                ? !canWrite || !hasMessageContent(activeReply.answer)
                : pending ||
                  mediaUpload?.busy ||
                  (!!mediaUpload?.attachment && !mediaUpload.enabled) ||
                  (!commandDraft &&
                    (!canWrite ||
                      (hasSelectionReplies
                        ? selectionReplies?.some(({ ready }) => !ready)
                        : !hasMessageContent(draft) &&
                          !mediaUpload?.attachment)))
            }
            aria-label={
              activeReply
                ? "Save reply"
                : commandDraft
                  ? "Run command"
                  : "Send message"
            }
          >
            {activeReply ? (
              <span class="reply-icon" aria-hidden="true" />
            ) : pending ? (
              "…"
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 20V4m-6 6 6-6 6 6" />
              </svg>
            )}
          </button>
        </div>
      </form>
      {libraryOpen && (
        <Suspense fallback={null}>
          <LibraryPicker
            account={account ?? ""}
            anchor={libraryButton}
            openedAt={libraryOpenedAt.current}
            closing={libraryClosing}
            canSelect={attachAllowed}
            canEmoji={canWrite && !pending}
            select={(media) => mediaUpload?.select?.(media)}
            selectEmoji={(emoji) => {
              const start = input.current?.selectionStart ?? draft.length;
              const end = input.current?.selectionEnd ?? start;
              edit(draft.slice(0, start) + emoji + draft.slice(end));
              requestAnimationFrame(() => {
                focusControl(input.current, { preventScroll: true });
                input.current?.setSelectionRange(
                  start + emoji.length,
                  start + emoji.length,
                );
                selectCaret();
              });
            }}
            close={(reason) => {
              setLibraryOpen(false);
              setLibraryClosing(false);
              if (reason !== "history") focusControl(input.current);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

function CancelReplyIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

function ReplyComposerPreview({
  reply,
  cancel,
}: {
  reply: { from: string; text: string } | null;
  cancel: (() => void) | undefined;
}) {
  if (!reply) return null;
  return (
    <div class="reply-composer">
      <div>
        <strong>
          Reply to <DisplayName name={reply.from} interactive />
        </strong>
        <p dir="auto">{Array.from(reply.text).slice(0, 160).join("")}</p>
      </div>
      <button type="button" aria-label="Cancel reply" onClick={cancel}>
        <CancelReplyIcon />
      </button>
    </div>
  );
}
