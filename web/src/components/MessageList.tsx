import type { SelectionExcerpt } from "../features/conversation/selectionReply.ts";
import type { TimelineEntry } from "../features/conversation/console.ts";
import { DisplayName } from "./DisplayName.tsx";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { useHtmlGates } from "../hooks/useHtmlGates.ts";
import { useReplyJump } from "../hooks/useReplyJump.ts";
import { HtmlGateContext } from "./HtmlGateContext.ts";
import type { RefObject } from "preact";
import type { VirtualTimelineHandle } from "../hooks/useVirtualTimeline.ts";
import { useVirtualTimeline } from "../hooks/useVirtualTimeline.ts";
import { useTimelineMotion } from "../hooks/useTimelineMotion.ts";
import { ContentMotionContext } from "../hooks/useContentResizeMotion.ts";
import { memo } from "preact/compat";
import type { Message } from "../api/protocol.ts";
import {
  messageDate,
  groupedMessage,
  sameMinuteMessage,
} from "../features/conversation/messages.ts";
import { messageActions } from "../features/conversation/permissions.ts";
import type { NotificationStatusContext } from "./NotificationStatus.tsx";
import { ConsoleOutput } from "./ConsoleOutput.tsx";
import { SelectionReplyButton } from "./SelectionReplyButton.tsx";
import { ConsoleMessage } from "./ConsoleMessage.tsx";
interface Props {
  motionScope: string;
  notificationContext?: NotificationStatusContext | undefined;
  revision: number;
  historyReady: boolean;
  messageBars?: boolean;
  atBottom: RefObject<boolean>;
  entries: TimelineEntry[];
  username: string;
  avatars?: Record<string, string> | undefined;
  pending: boolean;
  debug: boolean;
  allowHtml: boolean;
  latex: boolean;
  permissions: string[];
  unreadBoundary: number | null;
  onReact: (message: Message, value: string) => void;
  onEdit: (message: Message, value: string) => Promise<boolean>;
  onReply: (message: Message) => void;
  onSelectReply?:
    ((message: Message, excerpt: SelectionExcerpt) => void) | undefined;
  onDelete: (message: Message) => void;
  onSelectText?: ((message: Message) => void) | undefined;
  loadSequence: (sequence: number) => void;
  mediaJump?: { sequence: number } | undefined;
  onMediaJumpHandled?: () => void;
  historyElement: RefObject<HTMLElement>;
  virtualTimeline: RefObject<VirtualTimelineHandle>;
  end: RefObject<HTMLDivElement>;
  onScroll: () => void;
  onScrollInput?: () => void;
}
export const MessageList = memo(function MessageList({
  motionScope,
  notificationContext,
  revision,
  historyReady,
  messageBars = false,
  atBottom,
  entries,
  username,
  avatars,
  pending,
  debug,
  allowHtml,
  latex,
  permissions,
  unreadBoundary,
  onReact,
  onEdit,
  onReply,
  onSelectReply,
  onDelete,
  onSelectText,
  loadSequence,
  mediaJump,
  onMediaJumpHandled,
  historyElement,
  virtualTimeline,
  end,
  onScroll,
  onScrollInput,
}: Props) {
  const announcementWatermark = useRef<{
    scope: string;
    through: number;
  } | null>(null);
  const [announcements, setAnnouncements] = useState<Message[]>([]);
  useEffect(() => {
    if (!historyReady) return;
    const previous = announcementWatermark.current;
    const sameScope = previous?.scope === motionScope;
    const canAnnounce = sameScope && atBottom.current;
    const additions: Message[] = [];
    let through = sameScope ? previous.through : 0;
    for (const entry of entries) {
      if (entry.kind !== "message") continue;
      const message = entry.message;
      through = Math.max(through, message.sequence);
      if (canAnnounce && message.sequence > previous.through) {
        additions.push(message);
        if (additions.length > 5) additions.shift();
      }
    }
    // Initial history, backfill and virtual remounts stay silent.
    setAnnouncements((current) =>
      current.length || additions.length ? additions : current,
    );
    announcementWatermark.current = { scope: motionScope, through };
  }, [entries, motionScope, historyReady, atBottom]);
  const { gates, gateRevision, expandedMessages, expansion } = useHtmlGates(
    entries,
    motionScope,
    allowHtml,
    atBottom,
  );
  const virtualWindow = useVirtualTimeline(
    entries,
    historyElement,
    virtualTimeline,
    atBottom,
    useMemo(
      () => ({ gateRevision, allowHtml, latex }),
      [gateRevision, allowHtml, latex],
    ),
    motionScope,
  );
  useTimelineMotion(
    entries,
    motionScope,
    revision,
    historyReady,
    historyElement,
    atBottom,
    virtualWindow,
  );
  const jumpToReply = useReplyJump(
    entries,
    motionScope,
    historyElement,
    virtualTimeline,
    atBottom,
    loadSequence,
    expansion,
  );
  useLayoutEffect(() => {
    if (mediaJump) {
      jumpToReply(mediaJump);
      onMediaJumpHandled?.();
    }
  }, [mediaJump, jumpToReply, onMediaJumpHandled]);
  const renderedEntries = virtualWindow.visible.map((entry, localIndex) => {
    const index = virtualWindow.start + localIndex;
    if (entry.kind !== "message")
      return (
        <div key={entry.key} data-virtual-key={entry.key}>
          <ConsoleOutput
            entry={entry}
            notificationContext={notificationContext}
          />
        </div>
      );
    const actions = messageActions(entry.message, username, permissions);
    const date = messageDate(entry.message.time);
    const previous = entries[index - 1];
    const newDay =
      previous?.kind !== "message" ||
      messageDate(previous.message.time).key !== date.key;
    const isUnreadBoundary = entry.message.sequence === unreadBoundary;
    const next = entries[index + 1];
    const connectsPrevious =
      !isUnreadBoundary &&
      previous?.kind === "message" &&
      sameMinuteMessage(entry.message, previous.message);
    const connectsNext =
      next?.kind === "message" &&
      next.message.sequence !== unreadBoundary &&
      sameMinuteMessage(next.message, entry.message);
    const grouped =
      !isUnreadBoundary &&
      previous?.kind === "message" &&
      (messageBars
        ? sameMinuteMessage(entry.message, previous.message)
        : groupedMessage(entry.message, previous.message));
    return (
      <div key={entry.key} data-virtual-key={entry.key}>
        {newDay && (
          <div class="message-day">
            <time dateTime={date.iso}>{date.label}</time>
          </div>
        )}
        {isUnreadBoundary && <div class="unread-divider">New messages</div>}
        <ConsoleMessage
          message={entry.message}
          avatar={avatars?.[entry.message.from]}
          expanded={
            expandedMessages.get(entry.message.id) === entry.message.text
          }
          onExpandedChange={expansion}
          self={username}
          date={date}
          grouped={grouped && !entry.message.reply}
          connectsPrevious={connectsPrevious}
          connectsNext={connectsNext}
          pending={pending}
          debug={debug}
          allowHtml={allowHtml}
          latex={latex}
          canReact={actions.react}
          canReply={actions.reply}
          canSelectReply={Boolean(onSelectReply && actions.reply && !pending)}
          canEdit={actions.edit}
          anchorEditorBottom={index === entries.length - 1}
          canDelete={actions.retract}
          onEdit={onEdit}
          onReact={onReact}
          onDelete={onDelete}
          onSelectText={onSelectText}
          onReply={onReply}
          onJumpToReply={jumpToReply}
        />
      </div>
    );
  });
  return (
    <ContentMotionContext.Provider value={atBottom}>
      <HtmlGateContext.Provider value={gates}>
        <section
          ref={historyElement}
          onScroll={onScroll}
          onWheelCapture={onScrollInput}
          onTouchMoveCapture={onScrollInput}
          onPointerDownCapture={(event) => {
            if (event.target === event.currentTarget) onScrollInput?.();
          }}
          onKeyDownCapture={(event) => {
            if (
              [
                "ArrowUp",
                "ArrowDown",
                "PageUp",
                "PageDown",
                "Home",
                "End",
                " ",
              ].includes(event.key)
            )
              onScrollInput?.();
          }}
          class="message-list console-history"
          aria-label="Conversation history"
          tabIndex={0}
        >
          <div class="timeline-rows">
            <div
              aria-hidden="true"
              style={{
                height: Math.max(0, virtualWindow.top),
                marginBlockStart: Math.min(0, virtualWindow.top),
              }}
            />
            {renderedEntries}
            <div aria-hidden="true" style={{ height: virtualWindow.bottom }} />
            <div ref={end} />
          </div>
        </section>
        {onSelectReply &&
          !pending &&
          permissions.includes("w:message.create") && (
            <SelectionReplyButton
              key={motionScope}
              history={historyElement}
              onReply={(id, excerpt) => {
                const entry = entries.find(
                  (candidate) =>
                    candidate.kind === "message" && candidate.message.id === id,
                );
                if (entry?.kind === "message")
                  onSelectReply(entry.message, excerpt);
              }}
            />
          )}
        <div
          class="visually-hidden"
          role="log"
          aria-label="New messages"
          aria-live="polite"
          aria-relevant="additions"
        >
          {announcements.map((message) => (
            <p key={message.id}>
              <DisplayName name={message.from} />:{" "}
              {Array.from(message.text).slice(0, 2000).join("")}
            </p>
          ))}
        </div>
      </HtmlGateContext.Provider>
    </ContentMotionContext.Provider>
  );
});
