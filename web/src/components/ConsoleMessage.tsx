import type { ReplyJumpTarget } from "../features/conversation/selectionReply.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { ContactInfoTrigger } from "./ContactInfoTrigger.tsx";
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
import { ReplyQuote, ReplyJumpContext } from "./ReplyQuote.tsx";
import type { Message } from "../api/protocol.ts";
import {
  mentionedText,
  mentionedCommand,
} from "../features/conversation/interactions.ts";
import type { MessageDate } from "../features/conversation/messages.ts";
import { useMessageEditorLayout } from "../hooks/useMessageEditorLayout.ts";
import { useEvent } from "../hooks/useEvent.ts";
import { useMessageHoverTooltip } from "../hooks/useMessageHoverTooltip.tsx";
import { useReactionPlacement } from "../hooks/useReactionPlacement.ts";
import { ReactionPicker } from "./ReactionPicker.tsx";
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
  canSelectReply = false,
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
  onSelectText,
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
  canSelectReply?: boolean;
  canDelete: boolean;
  canEdit: boolean;
  expanded: boolean;
  onExpandedChange: (message: Message, expanded: boolean) => void;
  anchorEditorBottom?: boolean;
  onEdit: (message: Message, value: string) => Promise<boolean>;
  onReact: (message: Message, value: string) => void;
  onReply: (message: Message) => void;
  onDelete: (message: Message) => void;
  onJumpToReply: (reply: ReplyJumpTarget) => void;
  onSelectText?: ((message: Message) => void) | undefined;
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
      <ReactionPicker
        disabled={pending}
        value={reaction}
        onInput={setReaction}
        onSelect={(value) => {
          onReact(message, value);
          onDone();
        }}
      />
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
  const menuEnabled =
    !editing &&
    !pending &&
    (actions.length > 0 || canReact || debug || Boolean(message.text));
  const swipeReply = canReply && !editing && !pending;
  const messageMenu = useMessageActionMenu(
    menuEnabled,
    swipeReply ? () => onReply(message) : undefined,
  );
  const hoverTooltip = useMessageHoverTooltip(message.reactions);
  const menuActions = messageMenu.stickerAction
    ? [messageMenu.stickerAction, ...actions]
    : actions;
  return (
    <article
      id={`message-${message.id}`}
      ref={messageMenu.row}
      tabIndex={menuEnabled ? 0 : undefined}
      aria-haspopup={menuEnabled ? "menu" : undefined}
      aria-keyshortcuts={menuEnabled ? "ContextMenu Shift+F10" : undefined}
      data-message-menu={menuEnabled ? "" : undefined}
      data-sequence={message.sequence}
      data-select-reply={canSelectReply && !editing ? message.id : undefined}
      data-swipe-reply={swipeReply ? "" : undefined}
      data-touch-menu-open={messageMenu.position?.touchHold ? "" : undefined}
      class={`chat-message ${message.from === self ? "own" : ""} ${grouped ? "grouped" : ""} ${connectsPrevious ? "message-bar-continued" : ""} ${connectsNext ? "message-bar-continues" : ""}`}
      {...messageMenu.gesture}
      {...hoverTooltip.events}
    >
      {grouped && (
        <time
          class="continuation-time"
          dateTime={date.iso}
          data-message-tooltip={date.full}
          aria-label={date.full}
        >
          {date.time}
        </time>
      )}
      {!grouped && (
        <ContactInfoTrigger name={message.from} avatar>
          <Avatar
            url={avatar}
            name={message.from}
            fallbackContent={
              <span class="message-avatar-initial" aria-hidden="true">
                {Array.from(message.from)[0]?.toUpperCase()}
              </span>
            }
          />
        </ContactInfoTrigger>
      )}
      <div class="message-content" data-name-color={authorColor}>
        {!grouped && (
          <header class="message-meta">
            <strong class="message-author" data-name-color={authorColor}>
              <DisplayName name={message.from} interactive />
            </strong>
            <time
              dateTime={date.iso}
              data-message-tooltip={date.full}
              aria-label={date.full}
            >
              {date.time}
            </time>
          </header>
        )}
        {reply && <ReplyQuote quote={reply} onJump={onJumpToReply} />}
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
                  value={messageMenu.registerSticker}
                >
                  <ReplyJumpContext.Provider value={onJumpToReply}>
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
                  </ReplyJumpContext.Provider>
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
              data-message-tooltip={users.join(", ")}
              aria-description={users.join(", ")}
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
              <div ref={placement.picker} class="reaction-picker">
                {reactionOpen &&
                  renderReactionChoices(() => {
                    if (
                      placement.picker.current?.contains(document.activeElement)
                    )
                      focusControl(
                        placement.anchor.current?.querySelector("summary"),
                        {
                          preventScroll: true,
                        },
                      );
                    setReactionOpen(false);
                  })}
              </div>
            </details>
          )}
        </div>
      </div>
      {hoverTooltip.tooltip}
      {messageMenu.position && (
        <MessageActionMenu
          position={messageMenu.position}
          trigger={messageMenu.row}
          dismissOnAnchorPointerDown
          copyText={message.text}
          onSelectText={onSelectText && (() => onSelectText(message))}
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
          onClose={messageMenu.close}
        />
      )}
    </article>
  );
});
