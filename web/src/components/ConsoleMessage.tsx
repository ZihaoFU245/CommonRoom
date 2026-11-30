import { focusControl } from "../features/preferences/inputFocus.ts";
import { UserCardTrigger } from "./UserCardTrigger.tsx";
import { DisplayName } from "./DisplayName.tsx";
import { Avatar } from "./Avatar.tsx";
import { CollapsibleMessage } from "./CollapsibleMessage.tsx";
import {
  hasMessageContent,
  singleEmoji,
} from "../features/conversation/messageContent.ts";
import { memo } from "preact/compat";
import { MarkdownMessage as Markdown } from "./MarkdownMessage.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Message, Reply } from "../api/protocol.ts";
import {
  mentionedText,
  mentionedCommand,
} from "../features/conversation/interactions.ts";
import type { MessageDate } from "../features/conversation/messages.ts";
import { useMessageEditorLayout } from "../hooks/useMessageEditorLayout.ts";
import { useEvent } from "../hooks/useEvent.ts";
import { useReactionPlacement } from "../hooks/useReactionPlacement.ts";
import { Mention } from "./Mention.tsx";
import { useNameColor } from "./NameColorContext.ts";
import {
  MessageActionMenu,
  StickerActionsContext,
  useMessageActionMenu,
  type MessageAction,
} from "./MessageActionMenu.tsx";

export const ConsoleMessage = memo(function ConsoleMessage({
  message,
  avatar,
  self,
  date,
  grouped,
  connectsPrevious = false,
  connectsNext = false,
  pending,
  debug,
  allowHtml,
  latex,
  canReact,
  canReply,
  canDelete,
  canEdit,
  expanded,
  onExpandedChange,
  anchorEditorBottom = false,
  onEdit,
  onReact,
  onReply,
  onDelete,
  onJumpToReply,
}: {
  message: Message;
  avatar?: string | undefined;
  self: string;
  date: MessageDate;
  grouped: boolean;
  connectsPrevious?: boolean;
  connectsNext?: boolean;
  pending: boolean;
  debug: boolean;
  allowHtml: boolean;
  latex: boolean;
  canReact: boolean;
  canReply: boolean;
  canDelete: boolean;
  canEdit: boolean;
  expanded: boolean;
  onExpandedChange: (message: Message, expanded: boolean) => void;
  anchorEditorBottom?: boolean;
  onEdit: (message: Message, value: string) => Promise<boolean>;
  onReact: (message: Message, value: string) => void;
  onReply: (message: Message) => void;
  onDelete: (message: Message) => void;
  onJumpToReply: (reply: Reply) => void;
}) {
  const [imageOnlyText, setImageOnlyText] = useState<string>();
  const onImageOnly = useEvent((text: string, imageOnly: boolean) =>
    setImageOnlyText(imageOnly ? text : undefined),
  );
  const imageOnly = !!message.markdown && imageOnlyText === message.text;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const {
    input: editor,
    body: messageBody,
    prepareTransition,
  } = useMessageEditorLayout({
    active: editing && canEdit,
    text: editText,
    anchorBottom: anchorEditorBottom,
  });
  function changeEditing(next: boolean) {
    prepareTransition();
    setEditing(next);
  }
  const editOriginal = useRef("");
  const [editError, setEditError] = useState("");
  const [reaction, setReaction] = useState("");
  const [reactionOpen, setReactionOpen] = useState(false);
  const reactionLabel = `Add reaction to ${message.from}'s message`;
  function renderReactionChoices(onDone: () => void) {
    return (
      <>
        <div class="reaction-choices">
          {["👍", "❤️", "😂", "🎉", "👀"].map((value) => (
            <button
              key={value}
              type="button"
              disabled={pending}
              aria-label={`Add reaction ${value}`}
              onClick={() => {
                onReact(message, value);
                onDone();
              }}
            >
              {value}
            </button>
          ))}
        </div>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (pending || !reaction.trim()) return;
            onReact(message, reaction);
            setReaction("");
            onDone();
          }}
        >
          <input
            name="reaction"
            aria-label="Custom reaction"
            placeholder="Emoji or text"
            value={reaction}
            onInput={(event) => setReaction(event.currentTarget.value)}
          />
          <button disabled={pending || !reaction.trim()}>Add</button>
        </form>
      </>
    );
  }
  const placement = useReactionPlacement(reactionOpen);
  useEffect(() => {
    if (!reactionOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !placement.anchor.current?.contains(event.target)
      ) {
        setReactionOpen(false);
      }
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setReactionOpen(false);
        focusControl(placement.anchor.current?.querySelector("summary"));
      }
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("keydown", dismissEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("keydown", dismissEscape);
    };
  }, [reactionOpen, placement.anchor]);
  const editValue = editText.trim();
  const validEdit =
    editing &&
    hasMessageContent(editValue) &&
    Array.from(editValue).length <= 4000;
  const reply = message.reply;
  const authorColor = useNameColor(message.from);
  const replyColor = useNameColor(reply?.from ?? "");
  const mentionAll = message.mention_all === true;
  const text = mentionedText(message.text, message.mentions, mentionAll);
  const invocation = mentionedCommand(message.text, message.mentions);
  const emoji = singleEmoji(message.text);
  const actions: MessageAction[] = [];
  if (canReply)
    actions.push({
      label: "Reply",
      accessibleLabel: `Reply to ${message.from}'s message`,
      disabled: pending,
      run: () => onReply(message),
    });
  if (canEdit)
    actions.push({
      label: "Edit",
      accessibleLabel:
        message.from === self ? "Edit your message" : "Edit message",
      disabled: pending || editing,
      run: () => {
        editOriginal.current = message.text;
        setEditText(message.text);
        setEditError("");
        changeEditing(true);
      },
    });
  if (canDelete)
    actions.push({
      label: "Delete",
      accessibleLabel:
        message.from === self ? "Delete your message" : "Delete message",
      disabled: pending,
      run: () => onDelete(message),
    });
  const hasMobileActions =
    actions.length > 0 || canReact || debug || Boolean(message.text);
  const swipeReply = canReply && !editing && !pending;
  const mobileActions = useMessageActionMenu(
    !editing && !pending && hasMobileActions,
    swipeReply ? () => onReply(message) : undefined,
  );
  const menuActions = mobileActions.stickerAction
    ? [mobileActions.stickerAction, ...actions]
    : actions;
  return (
    <article
      id={`message-${message.id}`}
      data-sequence={message.sequence}
      data-swipe-reply={swipeReply ? "" : undefined}
      data-touch-menu-open={mobileActions.position?.touchHold ? "" : undefined}
      class={`chat-message ${message.from === self ? "own" : ""} ${grouped ? "grouped" : ""} ${connectsPrevious ? "message-bar-continued" : ""} ${connectsNext ? "message-bar-continues" : ""}`}
      {...mobileActions.gesture}
    >
      {hasMobileActions && (
        <button
          class="message-action-trigger visually-hidden"
          type="button"
          ref={mobileActions.trigger}
          disabled={pending || editing}
          aria-label="Message actions"
          aria-haspopup="menu"
          aria-expanded={Boolean(mobileActions.position)}
          onClick={(event) =>
            mobileActions.position
              ? mobileActions.close()
              : mobileActions.openFromTrigger(event.detail === 0)
          }
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown") return;
            event.preventDefault();
            mobileActions.openFromTrigger(true);
          }}
        >
          <span aria-hidden="true">⋯</span>
        </button>
      )}
      {grouped && (
        <time
          class="continuation-time"
          dateTime={date.iso}
          title={date.full}
          aria-label={date.full}
        >
          {date.time}
        </time>
      )}
      {!grouped && (
        <UserCardTrigger name={message.from} avatar>
          <Avatar url={avatar} name={message.from} />
        </UserCardTrigger>
      )}
      <div class="message-content" data-name-color={authorColor}>
        {!grouped && (
          <header class="message-meta">
            <strong class="message-author" data-name-color={authorColor}>
              <DisplayName name={message.from} interactive />
            </strong>
            <time dateTime={date.iso} title={date.full} aria-label={date.full}>
              {date.time}
            </time>
          </header>
        )}
        {reply && (
          <button
            class="reply-quote"
            onClick={() => onJumpToReply(reply)}
            title={
              reply.sequence === undefined || reply.sequence === 0
                ? "Jump to original message if it is loaded"
                : "Jump to original message"
            }
          >
            <strong data-name-color={replyColor}>
              <DisplayName name={reply.from} />
            </strong>
            <span dir="auto">{reply.text}</span>
          </button>
        )}
        <form
          ref={messageBody}
          class={editing && canEdit ? "message-editor" : "message-body"}
          onSubmit={(event) => {
            event.preventDefault();
            if (!editing || !canEdit || pending || !validEdit) return;
            setEditError("");
            if (editValue === editOriginal.current) {
              changeEditing(false);
              return;
            }
            onEdit(message, editText).then(
              (saved) => {
                if (saved) changeEditing(false);
                else setEditError("Could not save your edit. Try again.");
              },
              () => setEditError("Could not save your edit. Try again."),
            );
          }}
        >
          {editing && canEdit ? (
            <>
              <textarea
                name="message-edit"
                dir="auto"
                rows={1}
                aria-label={
                  message.from === self ? "Edit your message" : "Edit message"
                }
                ref={editor}
                value={editText}
                disabled={pending}
                onInput={(event) => setEditText(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !pending) {
                    event.preventDefault();
                    changeEditing(false);
                  }
                }}
              />
              {editError && <p role="alert">{editError}</p>}
              <div>
                <button
                  type="submit"
                  class="primary"
                  disabled={pending || !validEdit}
                >
                  Save
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => changeEditing(false)}
                >
                  Cancel
                </button>
              </div>
            </>
          ) : (
            <CollapsibleMessage
              imageOnly={imageOnly}
              expanded={expanded}
              onExpandedChange={(next) => onExpandedChange(message, next)}
            >
              {emoji ? (
                <p class="message-single-emoji" dir="auto">
                  {emoji}
                </p>
              ) : invocation ? (
                <p dir="auto">
                  <Mention text={invocation.mention} />
                  {invocation.separator}
                  <code>{invocation.command}</code>
                </p>
              ) : message.markdown ? (
                <StickerActionsContext.Provider
                  value={mobileActions.registerSticker}
                >
                  <Markdown
                    messageKey={message.id}
                    text={message.text}
                    mentions={message.mentions}
                    mentionAll={mentionAll}
                    allowHtml={allowHtml}
                    latex={latex}
                    imageOnly={imageOnly}
                    onImageOnly={onImageOnly}
                  />
                </StickerActionsContext.Provider>
              ) : (
                <p dir="auto">
                  {text.map((part, index) =>
                    part.mention ? (
                      <Mention
                        key={index}
                        text={part.text}
                        roomWide={mentionAll && part.text === "@all"}
                      />
                    ) : (
                      part.text
                    ),
                  )}
                </p>
              )}
            </CollapsibleMessage>
          )}
        </form>
        {message.edited && <span class="message-edited">edited</span>}
        {debug && detailsOpen && (
          <dl id={`details-${message.id}`} class="message-debug">
            <dt>Message ID</dt>
            <dd>
              <code>{message.id}</code>
            </dd>
            <dt>Sender</dt>
            <dd>{message.from}</dd>
            <dt>Recipient</dt>
            <dd>{message.to ?? "Room"}</dd>
            <dt>Timestamp</dt>
            <dd>
              {date.full} ({message.time})
            </dd>
            <dt>Sequence</dt>
            <dd>{message.sequence}</dd>
          </dl>
        )}
        <div class="message-reactions">
          {Object.entries(message.reactions || {}).map(([value, users]) => (
            <button
              key={value}
              disabled={pending || !canReact}
              aria-pressed={users.includes(self)}
              title={users.join(", ")}
              aria-label={`React ${value}: ${users.length}`}
              onClick={() => onReact(message, value)}
            >
              {value}
              <span>{users.length}</span>
            </button>
          ))}
        </div>
        <div
          class={`message-actions ${editing || reactionOpen || (debug && detailsOpen) ? "open" : ""}`}
        >
          {actions.map((action) => (
            <button
              key={action.label}
              class="message-inline-action"
              type="button"
              disabled={action.disabled}
              aria-label={action.accessibleLabel}
              onClick={action.run}
            >
              {action.label}
            </button>
          ))}
          {canReact && (
            <details
              ref={placement.anchor}
              open={reactionOpen}
              onToggle={(event) => setReactionOpen(event.currentTarget.open)}
            >
              <summary
                aria-label={reactionLabel}
                onClick={(event) => {
                  event.preventDefault();
                  setReactionOpen(!reactionOpen);
                }}
              >
                +
              </summary>
              <div
                ref={placement.picker}
                class={`reaction-picker ${placement.above ? "above" : ""}`}
              >
                {renderReactionChoices(() => setReactionOpen(false))}
              </div>
            </details>
          )}
          {debug && (
            <button
              type="button"
              aria-label="Show message details"
              aria-expanded={detailsOpen}
              aria-controls={`details-${message.id}`}
              onClick={() => setDetailsOpen(!detailsOpen)}
            >
              ⋯
            </button>
          )}
        </div>
      </div>
      {mobileActions.position && (
        <MessageActionMenu
          position={mobileActions.position}
          trigger={mobileActions.trigger}
          copyText={message.text}
          actions={
            debug
              ? [
                  ...menuActions,
                  {
                    label: detailsOpen ? "Hide details" : "Show details",
                    accessibleLabel: detailsOpen
                      ? "Hide message details"
                      : "Show message details",
                    disabled: false,
                    run: () => setDetailsOpen(!detailsOpen),
                  },
                ]
              : menuActions
          }
          reaction={
            canReact
              ? { label: reactionLabel, render: renderReactionChoices }
              : undefined
          }
          onClose={mobileActions.close}
        />
      )}
    </article>
  );
});
