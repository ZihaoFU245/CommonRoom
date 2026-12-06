import { memo } from "preact/compat";
import { DisplayName } from "./DisplayName.tsx";
import { Avatar } from "./Avatar.tsx";
import { errorMessage, type Snapshot } from "../api/protocol.ts";
import { ConnectionIndicator } from "./ChatHeader.tsx";
import type { ConnectionStatus } from "../hooks/useConnection.ts";
import type { RefObject } from "preact";
import { Brand } from "./Brand.tsx";
import { UnreadBadge } from "./UnreadBadge.tsx";
import { ChatActionIcon, ChatSwipeRow } from "./ChatSwipeRow.tsx";
import { MessageActionMenu } from "./MessageActionMenu.tsx";
import {
  conversationActivity,
  conversationList,
  conversationPreview,
} from "../features/conversation/conversationList.ts";
import { messageDate } from "../features/conversation/messages.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { useSettingsMotion as useConversationListMotion } from "../hooks/useSettingsMotion.ts";
import type { useChatListPreferences } from "../hooks/useChatListPreferences.ts";
import { useChatRowMenu } from "../hooks/useChatRowMenu.ts";
import { useShortChatScroll } from "../hooks/useShortChatScroll.ts";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";

const relativeDate = new Intl.RelativeTimeFormat(undefined, {
  numeric: "auto",
});
const initialSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

function chatInitial(name: string) {
  const text = name.trimStart();
  return (
    initialSegmenter?.segment(text).containing(0)?.segment ??
    text[Symbol.iterator]().next().value ??
    ""
  );
}

interface Props {
  mobile: boolean;
  active: boolean;
  status?: ConnectionStatus;
  heading: RefObject<HTMLHeadingElement>;
  state: Snapshot;
  selected: string;
  peers: string[];
  preferences: ReturnType<typeof useChatListPreferences>;
  markRead: (view: string) => Promise<void>;
  choose: (name: string) => void;
  openProfile: () => void;
  profileOpen: boolean;
  settingsButton: RefObject<HTMLButtonElement>;
  updateUnread: boolean;
  compatibilityWarning?: string | undefined;
  toggleNotifications: () => void;
  notifications: boolean;
  logout: () => void;
}
export const Sidebar = memo(function Sidebar({
  mobile,
  active,
  status,
  heading,
  state,
  selected,
  peers,
  preferences,
  markRead,
  choose,
  openProfile,
  profileOpen,
  settingsButton,
  updateUnread,
  compatibilityWarning,
  toggleNotifications,
  notifications,
  logout,
}: Props) {
  const conversations = useMemo(
    () =>
      conversationList(
        state.rooms,
        peers,
        state.unread,
        state.display_names,
      ).sort((a, b) => preferences.comparePins(a.view, b.view)),
    [state.rooms, peers, state.unread, state.display_names, preferences],
  );
  const activity = useMemo(
    () =>
      mobile
        ? conversationActivity({
            rooms: state.rooms,
            direct: state.direct,
            private_access: state.private_access,
            unread: state.unread,
            username: state.username,
          })
        : undefined,
    [
      mobile,
      state.rooms,
      state.direct,
      state.private_access,
      state.unread,
      state.username,
    ],
  );
  const showPinnedHeading =
    conversations[0] !== undefined &&
    preferences.pinPosition(conversations[0].view) !== undefined;
  const chatOrder = mobile
    ? JSON.stringify([
        showPinnedHeading,
        ...conversations.map(({ view }) => view),
      ])
    : "";
  const today = new Date();
  const todayKey = messageDate(today.getTime() / 1000).key;
  today.setDate(today.getDate() - 1);
  const yesterdayKey = messageDate(today.getTime() / 1000).key;
  const list = useConversationListMotion<HTMLOListElement>();
  const chatMenu = useChatRowMenu(mobile, active);
  const { menu, close: closeMenu, trigger: menuTrigger } = chatMenu;
  const menuId = useId();
  const menuRow = menu
    ? conversations.findIndex(({ view }) => view === menu.view)
    : -1;
  const menuView = active && menuRow >= 0 ? menu?.view : undefined;
  const previousMenu = useRef<{
    menu: NonNullable<typeof menu>;
    row: number;
    hasHeading: boolean;
  }>();
  useLayoutEffect(() => {
    const previous = previousMenu.current;
    previousMenu.current = menu
      ? { menu, row: menuRow, hasHeading: showPinnedHeading }
      : undefined;
    if (
      !menu ||
      previous?.menu !== menu ||
      (previous.row === menuRow && previous.hasHeading === showPinnedHeading)
    )
      return;
    // The menu opens at a point in the viewport. Close it if its row moves.
    if (menuRow >= 0 && menu.position.keyboard)
      focusControl(menuTrigger.current, { preventScroll: true });
    closeMenu();
  }, [menu, menuRow, showPinnedHeading, closeMenu, menuTrigger]);
  const pinnedChats = conversations.filter(
    ({ view }) => preferences.pinPosition(view) !== undefined,
  );
  const pinIndex = pinnedChats.findIndex(({ view }) => view === menuView);
  const pinned = pinIndex >= 0;
  const marked = menuView !== undefined && preferences.isMarkedUnread(menuView);
  const menuUnread = Boolean(menuView && state.unread[menuView]?.count);
  const [actionStatus, setActionStatus] = useState<{
    text: string;
    error?: true;
  }>();
  const [movingPin, setMovingPin] = useState(false);
  function runPinMove(
    view: string,
    neighbor: string,
    direction: "up" | "down",
  ) {
    setMovingPin(true);
    setActionStatus(undefined);
    void preferences.movePin(view, neighbor, direction).then(
      () => {
        setMovingPin(false);
        setActionStatus({ text: `Pinned chat moved ${direction}.` });
      },
      (error: unknown) => {
        setMovingPin(false);
        setActionStatus({ text: errorMessage(error), error: true });
      },
    );
  }
  function runReadAction(view: string, read: boolean) {
    if (read) {
      setActionStatus(undefined);
      void markRead(view).then(
        () => setActionStatus({ text: "Chat marked as read." }),
        (error: unknown) =>
          setActionStatus({
            text: errorMessage(error),
            error: true,
          }),
      );
    } else if (
      !state.unread[view]?.count &&
      !preferences.isMarkedUnread(view)
    ) {
      preferences.change("unread", view, true);
      setActionStatus({ text: "Chat marked as unread." });
    }
  }
  const shortScroll = useShortChatScroll(
    mobile && active && conversations.length > 0 && !menuView,
    list,
  );
  return (
    <aside id="navigation" class="sidebar visible">
      <div class="sidebar-heading">
        {mobile ? (
          <>
            <h1 ref={heading} tabIndex={-1}>
              Chats
            </h1>
            {active && status && <ConnectionIndicator status={status} />}
          </>
        ) : (
          <Brand />
        )}
      </div>
      {compatibilityWarning && (
        <p class="server-compatibility-warning" role="status">
          {compatibilityWarning}
        </p>
      )}
      <nav
        class="navigation"
        aria-label={mobile ? "Chats" : "Conversations"}
        {...shortScroll}
      >
        <ol class="conversation-list" ref={list}>
          {showPinnedHeading && (
            <li key="pinned-heading" role="presentation">
              <h2 class="pinned-chats-heading">
                <ChatActionIcon kind="pin" /> Pinned chats
              </h2>
            </li>
          )}
          {conversations.map(({ view, kind, name, avatar }) => {
            const displayName =
              kind === "direct" &&
              state.display_names &&
              Object.hasOwn(state.display_names, name)
                ? (state.display_names[name] ?? name)
                : name;
            const unread = state.unread[view];
            const count = unread?.count ?? 0;
            const showDot = count === 0 && preferences.isMarkedUnread(view);
            const rowEvents = chatMenu.rowEvents(view);
            const badge = (showDot || count > 0) && (
              <span class="chat-unread-indicator">
                {showDot ? (
                  <span
                    class="chat-unread-dot"
                    role="img"
                    aria-label="Marked as unread"
                  />
                ) : (
                  <UnreadBadge count={count} />
                )}
              </span>
            );
            const recent = activity?.get(view);
            const latest = recent?.latest;
            const date =
              latest && (!unread || latest.sequence === unread.through)
                ? messageDate(latest.time)
                : undefined;
            const message = recent?.unread ?? (date ? latest : undefined);
            const preview = message && conversationPreview(message);
            const label = (
              <span class="chat-row-name" dir="auto">
                {kind === "direct" ? <DisplayName name={name} /> : name}
              </span>
            );
            const canRead = count > 0 || showDot;
            const chatButton = (
              <button
                key="chat"
                type="button"
                aria-current={selected === view ? "true" : undefined}
                class={`room-link ${selected === view ? "selected" : ""}`}
                onClick={() => choose(view)}
                {...rowEvents}
              >
                <span
                  class={`chat-row-icon ${kind === "direct" ? "private-chat-icon" : avatar ? "room-chat-icon" : ""}`}
                  aria-hidden="true"
                >
                  <span class="hash">
                    {mobile && !avatar
                      ? chatInitial(displayName)
                      : kind === "direct" || view.startsWith("@private:")
                        ? "↗"
                        : "#"}
                  </span>
                  {kind === "direct" && (
                    <Avatar url={state.avatars?.[name]} name={name} />
                  )}
                  {avatar && <Avatar url={avatar} name={name} />}
                </span>
                {mobile ? (
                  <span class="chat-row-details">
                    <span class="chat-row-title">
                      {label}
                      {date?.iso && (
                        <time
                          class="chat-row-time"
                          dateTime={date.iso}
                          title={date.full}
                        >
                          {date.key === todayKey
                            ? date.time
                            : date.key === yesterdayKey
                              ? relativeDate.format(-1, "day")
                              : date.label}
                        </time>
                      )}
                    </span>
                    {(preview || count > 0 || showDot) && (
                      <span class="chat-row-summary">
                        {preview && message && (
                          <span class="chat-row-preview" dir="auto">
                            {message.from === state.username ? (
                              "You: "
                            ) : kind === "room" ? (
                              <>
                                <DisplayName name={message.from} />
                                {": "}
                              </>
                            ) : null}
                            {preview}
                          </span>
                        )}
                        {badge}
                      </span>
                    )}
                  </span>
                ) : (
                  <>
                    {label}
                    {badge}
                  </>
                )}
              </button>
            );
            return (
              <li
                class="chat-list-row"
                key={view}
                data-menu-open={menuView === view || undefined}
                data-pinned={
                  preferences.pinPosition(view) !== undefined || undefined
                }
              >
                {mobile ? (
                  <ChatSwipeRow
                    canRead={canRead}
                    enabled={active && !menuView}
                    chatOrder={chatOrder}
                    onSwipe={(action) => runReadAction(view, action === "read")}
                  >
                    {chatButton}
                  </ChatSwipeRow>
                ) : (
                  chatButton
                )}
                {!mobile && (
                  <button
                    class="chat-row-more"
                    type="button"
                    aria-label={`Actions for ${displayName}`}
                    aria-haspopup="menu"
                    aria-expanded={menuView === view}
                    aria-controls={menuView === view ? menuId : undefined}
                    onContextMenu={(event) => rowEvents.onContextMenu(event)}
                    onClick={(event) =>
                      chatMenu.openFromButton(
                        view,
                        event.currentTarget,
                        !event.detail,
                      )
                    }
                    onKeyDown={(event) => {
                      if (
                        event.key !== "ArrowDown" &&
                        event.key !== "ContextMenu" &&
                        !(event.shiftKey && event.key === "F10")
                      )
                        return;
                      event.preventDefault();
                      chatMenu.openFromButton(view, event.currentTarget, true);
                    }}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="m4 6 4 4 4-4" />
                    </svg>
                  </button>
                )}
              </li>
            );
          })}
        </ol>
        {!conversations.length && (
          <p class="no-rooms">{mobile ? "No chats" : "No conversations"}</p>
        )}
      </nav>
      <p
        role="status"
        class={actionStatus?.error ? "no-rooms" : "visually-hidden"}
      >
        {actionStatus?.text}
      </p>
      {menuView && menu && (
        <MessageActionMenu
          className={mobile ? "" : "chat-action-menu"}
          id={menuId}
          label="Chat actions"
          position={menu.position}
          trigger={menuTrigger}
          onClose={closeMenu}
          actions={[
            {
              label: pinned ? "Remove from pinned" : "Pin Chat",
              accessibleLabel: pinned ? "Remove from pinned" : "Pin Chat",
              icon: <ChatActionIcon kind="pin" />,
              disabled: false,
              run: () => preferences.change("pinned", menuView, !pinned),
            },
            ...(pinned
              ? (["up", "down"] as const).map((direction) => {
                  const label = direction === "up" ? "Move up" : "Move down";
                  const neighbor =
                    pinnedChats[pinIndex + (direction === "up" ? -1 : 1)]?.view;
                  return {
                    label,
                    accessibleLabel: label,
                    icon: <ChatActionIcon kind={direction} />,
                    disabled:
                      movingPin ||
                      neighbor === undefined ||
                      !preferences.pinIsSaved(menuView) ||
                      !preferences.pinIsSaved(neighbor),
                    run: () => {
                      if (neighbor !== undefined)
                        runPinMove(menuView, neighbor, direction);
                    },
                  };
                })
              : []),
            {
              label: "Mark as read",
              accessibleLabel: "Mark as read",
              icon: <ChatActionIcon kind="read" />,
              disabled: !marked && !menuUnread,
              run: () => runReadAction(menuView, true),
            },
            {
              label: "Mark as unread",
              accessibleLabel: "Mark as unread",
              icon: <ChatActionIcon kind="unread" />,
              disabled: marked || menuUnread,
              run: () => runReadAction(menuView, false),
            },
          ]}
        />
      )}
      <div class="sidebar-bottom">
        <div class="profile">
          <div class="profile-identity">
            <Avatar
              url={state.avatars?.[state.username]}
              name={state.username}
              fallbackContent={
                <span class="profile-initial" aria-hidden="true">
                  {chatInitial(
                    state.display_names?.[state.username] ?? state.username,
                  ).toUpperCase()}
                </span>
              }
            />
            <span class="profile-name">
              <strong>
                <DisplayName name={state.username} />
              </strong>
              <small>
                {state.groups.includes("su")
                  ? "su"
                  : state.groups.join(", ") || "user"}
              </small>
            </span>
          </div>
          <button
            type="button"
            class="settings-toggle"
            ref={settingsButton}
            aria-expanded={profileOpen}
            aria-controls={profileOpen ? "user-profile" : undefined}
            onClick={openProfile}
            aria-label="Settings"
            aria-description={
              updateUnread ? "New version available" : undefined
            }
            data-update-unread={updateUnread || undefined}
            title="Profile & Settings"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m9 3-.6 2.2-1.7 1L4.5 6l-2 3.5L4 11v2l-1.5 1.5 2 3.5 2.2-.2 1.7 1L9 21h4l.6-2.2 1.7-1 2.2.2 2-3.5L18 13v-2l1.5-1.5-2-3.5-2.2.2-1.7-1L13 3H9Z" />
              <circle cx="11" cy="12" r="3" />
            </svg>
          </button>
          <button
            class="notification-toggle"
            onClick={toggleNotifications}
            aria-pressed={notifications}
            aria-label={
              notifications ? "Mute notifications" : "Unmute notifications"
            }
            title={notifications ? "Notifications on" : "Notifications muted"}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 17h14l-2-3V9a5 5 0 0 0-10 0v5l-2 3Zm5 3h4" />
              {!notifications && <path d="m3 3 18 18" />}
            </svg>
          </button>
          <button
            class="signout"
            onClick={logout}
            aria-label="Sign out"
            title="Sign out"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M10 5H5v14h5M9 12h11m-4-4 4 4-4 4" />
            </svg>
          </button>
        </div>
      </div>
    </aside>
  );
});
