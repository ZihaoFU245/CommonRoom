import {
  clientMetricClock,
  recordFirstChat,
  setClientDisplayScope,
} from "../api/clientMetrics.ts";
import { readStorage, writeStorage } from "../api/browserStorage.ts";
import { useChatListPreferences } from "../hooks/useChatListPreferences.ts";
import { UserCards } from "./UserCard.tsx";
import { resolveDisplayNames } from "../features/preferences/displayNames.ts";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";
import { usePreferenceSync } from "../hooks/usePreferenceSync.ts";
import { controlMotion } from "../features/preferences/motion.ts";
import { animateNavigation } from "../features/preferences/navigationMotion.ts";
import {
  settingsScreen,
  settingsDepth,
  type SettingsScreen,
  type SettingsSection,
} from "../features/preferences/settingsRoute.ts";
import { useLocalConsole } from "../hooks/useLocalConsole.ts";
import { useCommands } from "../hooks/useCommands.ts";
import { useReadTracking } from "../hooks/useReadTracking.ts";
import { useHistoryNoticeMotion } from "../hooks/useHistoryNoticeMotion.ts";
import { useHistoryPaging } from "../hooks/useHistoryPaging.ts";
import {
  mobileLayout,
  focusControl,
} from "../features/preferences/inputFocus.ts";
import { timelineAtBottom } from "../features/conversation/timelineScroll.ts";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
} from "preact/hooks";
import type { Snapshot, Message } from "../api/protocol.ts";
import { errorMessage } from "../api/protocol.ts";
import { api } from "../api/client.ts";
import { showChatNotification } from "../features/preferences/notifications.ts";
import {
  timeline,
  privatePeers,
  privateMessages,
} from "../features/conversation/console.ts";
import { DeleteConfirmation } from "./DeleteConfirmation.tsx";
import { Sidebar } from "./Sidebar.tsx";
import {
  ConversationInfo,
  type ConversationInfoPage,
} from "./ConversationInfo.tsx";
import { ChatHeader } from "./ChatHeader.tsx";
import { OutgoingPane } from "./OutgoingPane.tsx";
import { Settings } from "./Settings.tsx";
import { BotProgress } from "./BotProgress.tsx";
import { Composer } from "./Composer.tsx";
import { LibrarySourceContext } from "./LibrarySourceContext.ts";
import { MessageList } from "./MessageList.tsx";
import { useConnection } from "../hooks/useConnection.ts";
import { useBotCommands } from "../hooks/useBotCommands.ts";
import { useHistory } from "../hooks/useHistory.ts";
import { useComposerResize } from "../hooks/useComposerResize.ts";
import {
  useBotStatus,
  useChatPreferences,
} from "../hooks/useChatPreferences.ts";
import { useChatNotifications } from "../hooks/useChatNotifications.ts";
import type { useTheme } from "../hooks/useTheme.ts";
import type { VirtualTimelineHandle } from "../hooks/useVirtualTimeline.ts";
import { useEvent } from "../hooks/useEvent.ts";
import autoAnimate from "@formkit/auto-animate";
import {
  sameColors,
  resolvedColors,
  scopedColors,
  type NameColor,
} from "../features/preferences/nameColors.ts";
import { NameColorContext } from "./NameColorContext.ts";

function conversationInfoPage(
  value: string | null,
): ConversationInfoPage | undefined {
  return value === "notifications" || value === "appearance"
    ? value
    : undefined;
}

export function Chat({
  initial,
  onLogout,
  appearance,
}: {
  initial: Snapshot;
  onLogout: () => void;
  appearance: ReturnType<typeof useTheme>;
}) {
  const {
    fonts,
    setFonts,
    alwaysSendWithEnter,
    setAlwaysSendWithEnter,
    latex,
    setLatex,
    showNameColors,
    setShowNameColors,
    messageBars,
    setMessageBars,
    messageBarOpacity,
    setMessageBarOpacity,
    nameBorders,
    setNameBorders,
    allowHtml,
    setAllowHtml,
  } = useChatPreferences();
  const { theme, setTheme, seeds, setSeeds } = appearance;
  const [desktopSettingsOpen, setDesktopSettingsOpen] = useState(false);
  const [settings, setSettings] = useState(() =>
    settingsScreen(new URLSearchParams(location.hash.slice(1))),
  );
  const settingsOpen = desktopSettingsOpen || settings !== undefined;
  const [narrow, setNarrow] = useState(() => matchMedia(mobileLayout).matches);
  const [mobileHome, setMobileHome] = useState(
    () => !new URLSearchParams(location.hash.slice(1)).has("room"),
  );
  const conversationListOpen = narrow && mobileHome;
  useEffect(() => {
    const media = matchMedia(mobileLayout);
    const update = () => {
      if (media.matches)
        setMobileHome(!new URLSearchParams(location.hash.slice(1)).has("room"));
      setNarrow(media.matches);
    };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const [selected, setSelected] = useState(() => {
    const requested =
      new URLSearchParams(location.hash.slice(1)).get("room") || "";
    const peers = privatePeers(initial);
    return (requested.startsWith("@direct:") &&
      peers.includes(requested.slice(8))) ||
      initial.rooms.some((room) => room.name === requested)
      ? requested
      : (initial.rooms[0]?.name ?? (peers[0] ? `@direct:${peers[0]}` : ""));
  });
  const [infoView, setInfoView] = useState(() => {
    const params = new URLSearchParams(location.hash.slice(1));
    const info = params.get("info");
    return info === "1" || conversationInfoPage(info)
      ? params.get("room")
      : null;
  });
  const [infoPage, setInfoPage] = useState(() =>
    conversationInfoPage(
      new URLSearchParams(location.hash.slice(1)).get("info"),
    ),
  );
  const [infoContact, setInfoContact] = useState(() =>
    new URLSearchParams(location.hash.slice(1)).get("contact"),
  );
  const [draftPeers, setDraftPeers] = useState<string[]>([]);
  const initialSelection = useRef(selected);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [menu, setMenu] = useState(() => {
    const saved = readStorage("commonroom-sidebar-open");
    if (saved === "true" || saved === "false") return saved === "true";
    return true;
  });
  useEffect(() => {
    writeStorage("commonroom-sidebar-open", String(menu));
  }, [menu]);
  const menuButton = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const conversationHeading = useRef<HTMLHeadingElement>(null);
  const infoHeading = useRef<HTMLHeadingElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const previousMobilePage = useRef({ narrow, mobileHome, selected });
  useLayoutEffect(() => {
    const previous = previousMobilePage.current;
    previousMobilePage.current = { narrow, mobileHome, selected };
    if (
      !narrow ||
      (previous.narrow &&
        previous.mobileHome === mobileHome &&
        (mobileHome || previous.selected === selected))
    )
      return;
    focusControl((mobileHome ? listHeading : conversationHeading).current, {
      preventScroll: true,
    });
  }, [narrow, mobileHome, selected]);
  const animatedLayout = useRef<HTMLDivElement>(null);
  const historyNotices = useHistoryNoticeMotion();
  useEffect(() => {
    if (narrow || !animatedLayout.current) return;
    const animation = autoAnimate(animatedLayout.current, controlMotion);
    return () => animation.destroy?.();
  }, [narrow]);
  function closeMenu() {
    setMenu(false);
    requestAnimationFrame(() => focusControl(menuButton.current));
  }
  useEffect(() => {
    if (narrow || !menu || settingsOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenu();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [narrow, menu, settingsOpen]);
  const desiredRoom = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const historyElement = useRef<HTMLElement>(null);
  const activityArea = useRef<HTMLDivElement>(null);
  const virtualTimeline = useRef<VirtualTimelineHandle>(null);
  const atBottom = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const { output, ledger, append, complete, clearOutput } = useLocalConsole(
    initial,
    selected,
    selectedRef,
    atBottom,
  );
  const { notifications, notificationsRef, toggleNotifications, setMuted } =
    useChatNotifications(append);

  const {
    state,
    currentState,
    status,
    socket,
    botCommandVersions,
    botActivities,
  } = useConnection(
    initial,
    {
      onLogout,
      onSnapshot(previous, data) {
        const view = selectedRef.current;
        const oldId =
          previous.private_access[view]?.id ??
          previous.rooms.find((room) => room.name === view)?.id;
        if (
          oldId &&
          !data.private_access[view] &&
          !data.rooms.some((room) => room.name === view)
        ) {
          const renamedView =
            Object.keys(data.private_access).find(
              (key) => data.private_access[key]?.id === oldId,
            ) ?? data.rooms.find((room) => room.id === oldId)?.name;
          if (renamedView) {
            setSelected(renamedView);
            setInfoView((openView) =>
              openView === view ? renamedView : openView,
            );
          }
        }
        if (
          desiredRoom.current &&
          (data.rooms.some((r) => r.name === desiredRoom.current) ||
            (desiredRoom.current.startsWith("@direct:") &&
              privatePeers(data).includes(desiredRoom.current.slice(8))))
        ) {
          setSelected(desiredRoom.current);
          desiredRoom.current = null;
        }
      },
      onNotification: (notice) =>
        showChatNotification(notice, {
          enabled: notificationsRef.current,
          NotificationClass: window.Notification,
          worker: navigator.serviceWorker?.ready,
          background: document.hidden || !document.hasFocus(),
          selected: infoOpen ? "" : selectedRef.current,
          open: (view) => {
            window.focus();
            if (narrow || infoOpen) choose(view, { focusComposer: false });
            else setSelected(view);
          },
        }),
      onResult: (data) => commands.receive(data),
      onDisconnect: () => commands.disconnect(),
      whenIdle: (callback) => commands.whenIdle(callback),
    },
    showNameColors,
  );
  const preferenceSyncError = usePreferenceSync(state);
  const chatListPreferences = useChatListPreferences(state);
  const clearChatUnread = chatListPreferences.clearUnread;
  const pendingChatReads = useRef(new Map<string, Promise<void>>());
  const markChatRead = useEvent(async (view: string) => {
    const unread = currentState.current.unread[view];
    if (!unread?.count) {
      clearChatUnread(view);
      return;
    }
    const key = JSON.stringify([view, unread.through]);
    const pending = pendingChatReads.current.get(key);
    if (pending) return pending;
    const request = api
      .read(view, unread.through)
      .then(() => clearChatUnread(view))
      .finally(() => pendingChatReads.current.delete(key));
    pendingChatReads.current.set(key, request);
    return request;
  });
  useEffect(() => {
    if (!conversationListOpen && infoView !== selected)
      clearChatUnread(selected);
  }, [selected, conversationListOpen, clearChatUnread, infoView]);
  const [showBotStatus, setShowBotStatus] = useBotStatus(
    state.account_access.id,
    state.bot_status_preference === true,
  );
  const room = state.rooms.find((r) => r.name === selected);
  const peers = useMemo(
    () =>
      [
        ...new Set([
          ...draftPeers,
          ...privatePeers({
            username: state.username,
            direct: state.direct,
            private_peers: state.private_peers,
          }),
        ]),
      ].sort(),
    [state.private_peers, state.direct, state.username, draftPeers],
  );
  const direct = selected === "@direct" || selected.startsWith("@direct:");
  const peer = selected.startsWith("@direct:") ? selected.slice(8) : null;
  const hasConversation = Boolean(room || (peer && peers.includes(peer)));
  const infoOpen =
    hasConversation && infoView === selected && !conversationListOpen;
  const contact =
    room?.permissions.includes("r:member.list") &&
    infoContact &&
    room.members.includes(infoContact)
      ? infoContact
      : null;
  const infoSelected = contact ? `@direct:${contact}` : selected;
  const wasInfoOpen = useRef(false);
  useLayoutEffect(() => {
    if (infoOpen !== wasInfoOpen.current) {
      if (!conversationListOpen)
        focusControl((infoOpen ? infoHeading : infoButton).current, {
          preventScroll: true,
        });
      wasInfoOpen.current = infoOpen;
    }
  }, [infoOpen, conversationListOpen]);
  const tail = useMemo(
    () =>
      direct
        ? privateMessages(
            state.direct,
            state.username,
            peer,
            state.private_access[selected]?.id,
          )
        : room?.messages || [],
    [
      direct,
      peer,
      selected,
      state.direct,
      state.username,
      state.private_access,
      room?.messages,
    ],
  );
  const commands = useCommands({
    setNotificationsMuted: setMuted,
    openNotificationSettings: () => openSettingsSection("notifications"),

    botCommands: useBotCommands(
      room?.id ?? state.private_access[selected]?.id,
      botCommandVersions,
      `${state.account_access.id}:${state.sync?.instance ?? ""}:${state.policy_revision}`,
      useMemo(
        () =>
          new Map([
            ...state.rooms.map((item): [string, string] => [
              item.id,
              item.members.join("\0"),
            ]),
            ...Object.entries(state.private_access).map(
              ([view, access]): [string, string] => [access.id, view],
            ),
          ]),
        [state.rooms, state.private_access],
      ),
      status === "online",
    ),
    selected,
    direct,
    peer,
    state,
    room,
    socket,
    currentState,
    input,
    alwaysSendWithEnter,
    desiredRoom,
    setSelected,
    append,
    complete,
    clearOutput,
    logout: () => {
      logout().catch(reportUnexpectedError);
    },
  });
  const {
    draft,
    pending,
    replyTarget,
    setReplyTarget,
    hints,
    activeHint,
    send,
    edit,
    keydown,
    selectCaret,
    acceptHint,
    reactTo,
  } = commands;
  const {
    minimumComposerHeight,
    actualComposerHeight,
    startResize,
    moveResize,
    endResize,
    resizeComposer,
  } = useComposerResize(fonts.chat, input, draft);
  const {
    unread,
    historyReady,
    renderLedger,
    nameColors,
    messageDisplayNames,
    messages,
    historyError,
    lookahead,
    retryHistory,
    loading,
    hasBefore,
    hasAfter,
    loadOlder,
    loadNewer,
    loadLatest,
    loadSequence,
  } = useHistory(
    state,
    selected,
    tail,
    currentState,
    ledger,
    virtualTimeline,
    atBottom,
    showNameColors,
  );
  const displaySelection = useRef<{ name: string; started: number }>();
  const displayStart = useRef<number>();
  const conversationDisplayed =
    !conversationListOpen && !infoOpen && (Boolean(room) || direct);
  useLayoutEffect(() => {
    if (!conversationDisplayed) return;
    const pending = displaySelection.current;
    displayStart.current =
      pending?.name === selected ? pending.started : undefined;
    displaySelection.current = undefined;
    setClientDisplayScope(
      "conversation",
      displayStart.current ?? clientMetricClock(),
    );
    return () => setClientDisplayScope("conversation");
  }, [selected, conversationDisplayed, room?.id]);
  useLayoutEffect(() => {
    if (!conversationDisplayed || !historyReady) return;
    return recordFirstChat(displayStart.current);
  }, [selected, conversationDisplayed, room?.id, historyReady]);
  const viewDisplayNames = useMemo(
    () =>
      resolveDisplayNames(
        { ...state.display_names, ...room?.display_names },
        state.display_name_version,
        messageDisplayNames,
        room?.message_display_names ??
          (direct ? state.message_display_names : undefined),
      ),
    [
      state.display_names,
      room?.display_names,
      state.display_name_version,
      messageDisplayNames,
      room?.message_display_names,
      direct,
      state.message_display_names,
    ],
  );
  const viewColors = showNameColors
    ? resolvedColors(
        scopedColors(state.colors, room?.colors),
        state.color_version,
        nameColors,
        room?.name_colors ?? (direct ? state.name_colors : undefined),
      )
    : {};
  useHistoryPaging(
    historyElement,
    historyReady,
    loading,
    hasBefore,
    hasAfter,
    loadOlder,
    loadNewer,
  );
  const colors = useRef(viewColors);
  if (!sameColors(colors.current, viewColors)) colors.current = viewColors;
  const {
    unreadBoundary,
    acknowledgeVisible,
    rememberPosition,
    jumpToUnread,
    jumpToBottom,
    showJumpToBottom,
    showJumpToUnread,
    updateNavigation,
  } = useReadTracking({
    selected,
    conversationId: room?.id ?? state.private_access[selected]?.id,
    unread,
    messages,
    historyReady,
    output,
    settingsOpen: settingsOpen || infoOpen,
    conversationListOpen,
    status,
    loadSequence,
    virtualTimeline,
    atBottom,
    historyElement,
    hasAfter,
    loadLatest,
    historyLoading: loading,
  });
  const entries = useMemo(
    () => timeline(messages, output, renderLedger, selected),
    [messages, output, selected, renderLedger],
  );
  const handleReact = useEvent(reactTo);
  const handleEdit = useEvent(commands.editMessage);
  const handleDelete = useEvent((message: Message) =>
    commands.retract(message),
  );
  const handleReply = useEvent((message: Message) => {
    setReplyTarget({ ...message, view: selected });
    focusControl(input.current);
  });
  const handleLoadSequence = useEvent(loadSequence);
  const previousScroll = useRef<{ view: string; top: number } | null>(null);
  const handleScroll = useEvent(() => {
    const element = historyElement.current;
    const scrolling = virtualTimeline.current?.isScrolling?.() ?? false;
    if (element) {
      const previous = previousScroll.current;
      atBottom.current =
        !scrolling &&
        timelineAtBottom(
          element,
          atBottom.current === true,
          previous?.view === selected ? previous.top : undefined,
        );
      previousScroll.current = { view: selected, top: element.scrollTop };
    }
    rememberPosition();
    acknowledgeVisible();
    updateNavigation();
    if (scrolling) {
      lookahead.reset();
      return;
    }
    const prediction = element
      ? lookahead.observe(
          element.scrollTop,
          element.clientHeight,
          performance.now(),
        )
      : null;
    if (element && prediction && !loading && historyReady) {
      if (
        prediction.direction < 0 &&
        element.scrollTop < prediction.distance &&
        hasBefore
      )
        loadOlder();
      else if (
        prediction.direction > 0 &&
        element.scrollHeight - element.scrollTop - element.clientHeight <
          prediction.distance &&
        hasAfter
      )
        loadNewer();
    }
  });
  // Activity sits outside the scroller; keep a bottom-following view pinned
  // when the row appears, grows while drafting, or clears.
  useLayoutEffect(() => {
    const area = activityArea.current;
    if (!area) return;
    let height = area.getBoundingClientRect().height;
    const observer = new ResizeObserver(() => {
      const next = area.getBoundingClientRect().height;
      if (Math.abs(next - height) < 0.5) return;
      height = next;
      const viewport = historyElement.current;
      if (viewport && atBottom.current)
        viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);
  const defaultView =
    state.rooms[0]?.name ?? (peers[0] ? `@direct:${peers[0]}` : "");
  useEffect(() => {
    if ((peer && !peers.includes(peer)) || (!direct && !room)) {
      setInfoView(null);
      setSelected(defaultView);
    }
  }, [defaultView, room, peers, peer, direct, selected]);
  // Sync the selected route during the commit so a pending effect cannot
  // overwrite a history entry the browser has just restored.
  useLayoutEffect(() => {
    const params = new URLSearchParams(location.hash.slice(1));
    if (
      params.get("room") === selected ||
      (!params.has("room") && (narrow || selected === initialSelection.current))
    )
      return;
    if (!infoOpen) {
      params.delete("info");
      params.delete("contact");
    }
    if (selected) params.set("room", selected);
    else params.delete("room");
    const infoRoom = (
      history.state as {
        commonroomInfoRoom?: { id: string; route: string | null };
      } | null
    )?.commonroomInfoRoom;
    history.replaceState(
      infoRoom && infoRoom.id === room?.id
        ? {
            ...history.state,
            commonroomInfoRoom: { ...infoRoom, route: selected },
          }
        : history.state,
      "",
      params.size ? `#${params}` : location.pathname + location.search,
    );
  }, [selected, narrow, infoOpen, room?.id]);
  const traversedHash = useRef<string>();
  const historyTimer = useRef<number>();
  function goBack(steps: number, fallback: () => void) {
    if (historyTimer.current !== undefined) return;
    if (history.length <= steps) {
      fallback();
      return;
    }
    const source = location.href;
    historyTimer.current = window.setTimeout(() => {
      historyTimer.current = undefined;
      if (location.href === source) fallback();
    }, 500);
    history.go(-steps);
  }
  function openConversationInfo() {
    const params = new URLSearchParams(location.hash.slice(1));
    if (room) {
      history.replaceState(
        {
          ...history.state,
          commonroomInfoRoom: { id: room.id, route: params.get("room") },
        },
        "",
      );
    }
    params.set("room", selected);
    params.set("info", "1");
    params.delete("contact");
    history.pushState(
      {
        ...history.state,
        commonroomFromConversation: true,
        commonroomFromInfo: false,
        commonroomFromRoomInfo: false,
        commonroomInfoRoom: room ? { id: room.id, route: selected } : null,
      },
      "",
      `#${params}`,
    );
    setInfoPage(undefined);
    setInfoContact(null);
    setInfoView(selected);
  }
  function openMemberContact(name: string) {
    const params = new URLSearchParams(location.hash.slice(1));
    params.set("contact", name);
    history.pushState(
      { ...history.state, commonroomFromRoomInfo: true },
      "",
      `#${params}`,
    );
    setInfoContact(name);
  }
  function backToRoomInfo() {
    const fallback = () => {
      const params = new URLSearchParams(location.hash.slice(1));
      params.delete("contact");
      history.replaceState(
        { ...history.state, commonroomFromRoomInfo: false },
        "",
        `#${params}`,
      );
      setInfoContact(null);
    };
    const entry = history.state as { commonroomFromRoomInfo?: boolean } | null;
    if (entry?.commonroomFromRoomInfo) goBack(1, fallback);
    else fallback();
  }
  function openConversationInfoPage(page: ConversationInfoPage) {
    const params = new URLSearchParams(location.hash.slice(1));
    params.set("info", page);
    history.pushState(
      { ...history.state, commonroomFromInfo: true },
      "",
      `#${params}`,
    );
    setInfoPage(page);
  }
  function backFromConversationInfoPage() {
    const fallback = () => {
      const params = new URLSearchParams(location.hash.slice(1));
      params.set("info", "1");
      history.replaceState(
        { ...history.state, commonroomFromInfo: false },
        "",
        `#${params}`,
      );
      setInfoPage(undefined);
    };
    const entry = history.state as { commonroomFromInfo?: boolean } | null;
    if (entry?.commonroomFromInfo) goBack(1, fallback);
    else fallback();
  }
  const finishConversationExit = useEvent((roomId: string) => {
    if (!infoOpen || room?.id !== roomId) return;
    const params = new URLSearchParams(location.hash.slice(1));
    params.delete("info");
    params.delete("contact");
    const next = narrow
      ? ""
      : (state.rooms.find(({ id }) => id !== roomId)?.name ??
        (peers[0] ? `@direct:${peers[0]}` : selected));
    if (next) params.set("room", next);
    else params.delete("room");
    history.replaceState(
      {
        ...history.state,
        commonroomFromList: false,
        commonroomFromConversation: false,
        commonroomFromInfo: false,
        commonroomInfoRoom: null,
      },
      "",
      params.size ? `#${params}` : location.pathname + location.search,
    );
    setInfoView(null);
    setInfoPage(undefined);
    setInfoContact(null);
    if (narrow) setMobileHome(true);
    else setSelected(next);
  });
  function closeConversationInfo() {
    const fallback = () => {
      const params = new URLSearchParams(location.hash.slice(1));
      params.delete("info");
      params.delete("contact");
      history.replaceState(
        { ...history.state, commonroomFromConversation: false },
        "",
        `#${params}`,
      );
      setInfoView(null);
      setInfoPage(undefined);
      setInfoContact(null);
    };
    const entry: unknown = history.state;
    if (
      entry &&
      typeof entry === "object" &&
      "commonroomFromConversation" in entry &&
      entry.commonroomFromConversation === true
    ) {
      goBack(1, fallback);
    } else fallback();
  }
  const restoreSelection = useEvent((event: Event) => {
    const appTraversal = historyTimer.current !== undefined;
    window.clearTimeout(historyTimer.current);
    historyTimer.current = undefined;
    const hash = location.hash;
    const duplicate =
      event.type === "hashchange" && traversedHash.current === hash;
    traversedHash.current = event.type === "popstate" ? hash : undefined;
    if (duplicate) return;
    const params = new URLSearchParams(hash.slice(1));
    let room = params.get("room");
    const infoRoom = (
      history.state as {
        commonroomInfoRoom?: { id: string; route: string | null };
      } | null
    )?.commonroomInfoRoom;
    if (event.type === "popstate" && infoRoom && infoRoom.route === room) {
      const current = state.rooms.find(({ id }) => id === infoRoom.id)?.name;
      if (current && current !== (room ?? initialSelection.current)) {
        room = current;
        params.set("room", current);
        history.replaceState(
          {
            ...history.state,
            commonroomInfoRoom: { ...infoRoom, route: current },
          },
          "",
          `#${params}`,
        );
      }
    }
    if (room === "@command") {
      room = defaultView || null;
      if (room) params.set("room", room);
      else params.delete("room");
      history.replaceState(
        history.state,
        "",
        params.size ? `#${params}` : location.pathname + location.search,
      );
    }
    const nextSettings = settingsScreen(params);
    const home = !room;
    const requested = room || initialSelection.current;
    const hasRequested =
      state.rooms.some((room) => room.name === requested) ||
      (requested.startsWith("@direct:") && peers.includes(requested.slice(8)));
    const restore = () => {
      setSettings(nextSettings);
      setMobileHome(home);
      const info = params.get("info");
      const page = conversationInfoPage(info);
      setInfoView(room && hasRequested && (info === "1" || page) ? room : null);
      setInfoPage(page);
      setInfoContact(info === "1" || page ? params.get("contact") : null);
      if ((!narrow || !home) && hasRequested && requested !== selected) {
        rememberPosition();
        setSelected(requested);
      }
    };
    const depthChange = settingsDepth(nextSettings) - settingsDepth(settings);
    const direction = !narrow
      ? undefined
      : depthChange
        ? depthChange > 0
          ? "forward"
          : "back"
        : home !== mobileHome
          ? home
            ? "back"
            : "forward"
          : undefined;
    animateNavigation(
      direction,
      restore,
      // System navigation may already be animated even on browsers without the flag.
      !appTraversal ||
        (event instanceof PopStateEvent && event.hasUAVisualTransition),
    );
  });
  useEffect(() => {
    window.addEventListener("popstate", restoreSelection);
    window.addEventListener("hashchange", restoreSelection);
    return () => {
      window.clearTimeout(historyTimer.current);
      historyTimer.current = undefined;
      window.removeEventListener("popstate", restoreSelection);
      window.removeEventListener("hashchange", restoreSelection);
    };
  }, [restoreSelection]);
  async function logout() {
    try {
      await api.logout();
      onLogout();
    } catch (error) {
      append("/logout", errorMessage(error), true);
    }
  }
  function reportUnexpectedError(error: unknown) {
    append("Error", errorMessage(error), true);
  }
  function choose(
    name: string,
    { focusComposer = true }: { focusComposer?: boolean } = {},
  ) {
    clearChatUnread(name);
    if (name !== selected || conversationListOpen || infoOpen) {
      const started = clientMetricClock();
      if (started !== undefined) displaySelection.current = { name, started };
    }
    const select = () => {
      if (name !== selected || conversationListOpen || infoOpen) {
        const params = new URLSearchParams(location.hash.slice(1));
        params.set("room", name);
        params.delete("info");
        params.delete("contact");
        history.pushState(
          {
            ...history.state,
            commonroomFromList: conversationListOpen,
            commonroomFromConversation: false,
          },
          "",
          `#${params.toString()}`,
        );
      }
      rememberPosition();
      setMobileHome(false);
      setInfoView(null);
      setInfoContact(null);
      setSelected(name);
    };
    animateNavigation(
      narrow && (conversationListOpen || selected !== name)
        ? "forward"
        : undefined,
      select,
    );
    if (focusComposer) {
      if (infoOpen) requestAnimationFrame(() => focusControl(input.current));
      else focusControl(input.current);
    }
  }
  function backToConversations() {
    const entry: unknown = history.state;
    if (
      entry &&
      typeof entry === "object" &&
      "commonroomFromList" in entry &&
      entry.commonroomFromList === true
    ) {
      goBack(1, showConversationList);
    } else showConversationList();
  }
  function showConversationList() {
    const params = new URLSearchParams(location.hash.slice(1));
    params.delete("room");
    history.replaceState(
      { ...history.state, commonroomFromList: false },
      "",
      params.toString() ? `#${params}` : location.pathname + location.search,
    );
    animateNavigation("back", () => setMobileHome(true));
  }
  function ownedSettingsDepth() {
    const entry: unknown = history.state;
    if (
      !entry ||
      typeof entry !== "object" ||
      !("commonroomSettingsDepth" in entry)
    )
      return 0;
    const depth = entry.commonroomSettingsDepth;
    return depth === 1 || depth === 2 ? depth : 0;
  }
  function writeSettingsRoute(
    screen: SettingsScreen | undefined,
    replace: boolean,
  ) {
    const params = new URLSearchParams(location.hash.slice(1));
    if (screen) params.set("settings", screen);
    else params.delete("settings");
    const url = params.toString()
      ? `#${params}`
      : location.pathname + location.search;
    const existing: unknown = history.state;
    const entry = {
      ...(existing && typeof existing === "object" ? existing : {}),
      commonroomSettingsDepth: replace ? 0 : settingsDepth(screen),
    };
    if (replace) history.replaceState(entry, "", url);
    else history.pushState(entry, "", url);
    setSettings(screen);
  }
  function openSettings() {
    if (narrow)
      animateNavigation("forward", () => writeSettingsRoute("index", false));
    else setDesktopSettingsOpen(true);
  }
  function openSettingsSection(section: SettingsSection) {
    animateNavigation("forward", () => {
      if (!settings) {
        writeSettingsRoute("index", false);
        setDesktopSettingsOpen(false);
      }
      writeSettingsRoute(section, !ownedSettingsDepth());
    });
  }
  function backToSettingsIndex() {
    const fallback = () =>
      animateNavigation("back", () => writeSettingsRoute("index", true));
    if (ownedSettingsDepth() === 2) goBack(1, fallback);
    else fallback();
  }
  function closeSettings() {
    setDesktopSettingsOpen(false);
    if (!settings) return;
    const depth = ownedSettingsDepth();
    const fallback = () =>
      animateNavigation(narrow ? "back" : undefined, () =>
        writeSettingsRoute(undefined, true),
      );
    if (depth) goBack(depth, fallback);
    else fallback();
  }
  async function changeNameColor(color: NameColor | null, room: string | null) {
    await api.color(color, room);
  }
  function openDirectChat(name: string) {
    setDraftPeers((peers) => (peers.includes(name) ? peers : [...peers, name]));
    choose(`@direct:${name}`);
  }
  const view = (
    <div
      class={`chat-shell ${!narrow && menu ? "navigation-open" : ""} ${conversationListOpen ? "mobile-conversation-list" : ""} ${messageBars ? "show-message-bars" : ""} ${nameBorders ? "show-name-borders" : ""}`}
      style={{ "--message-bar-opacity": `${messageBarOpacity}%` }}
    >
      {!narrow && (
        <button
          class="navigation-toggle"
          ref={menuButton}
          aria-label={menu ? "Close navigation" : "Open navigation"}
          aria-expanded={menu}
          aria-controls="navigation"
          onClick={() => (menu ? closeMenu() : setMenu(true))}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path
              d={menu ? "m6 6 12 12M18 6 6 18" : "M5 6h14M5 12h14M5 18h14"}
            />
          </svg>
        </button>
      )}
      {commands.deleteConfirmation && (
        <DeleteConfirmation
          kind={commands.deleteConfirmation}
          onCancel={commands.cancelDelete}
          onConfirm={commands.confirmDelete}
        />
      )}
      {settingsOpen && (
        <Settings
          state={state}
          pending={commands.pending}
          onAccountCommand={commands.accountCommand}
          aliases={commands.aliases}
          onSaveAlias={commands.saveAliasMapping}
          onRemoveAlias={commands.removeAliasMapping}
          fonts={fonts}
          theme={theme}
          seeds={seeds}
          markdown={commands.markdown}
          onMarkdownChange={commands.changeMarkdown}
          alwaysSendWithEnter={alwaysSendWithEnter}
          onAlwaysSendWithEnterChange={setAlwaysSendWithEnter}
          latex={latex}
          onLatexChange={setLatex}
          nameColors={showNameColors}
          onNameColorsChange={setShowNameColors}
          messageBarOpacity={messageBarOpacity}
          onMessageBarOpacityChange={setMessageBarOpacity}
          messageBars={messageBars}
          onMessageBarsChange={setMessageBars}
          nameBorders={nameBorders}
          onNameBordersChange={setNameBorders}
          showBotStatus={showBotStatus}
          onShowBotStatusChange={setShowBotStatus}
          allowHtml={allowHtml}
          onAllowHtmlChange={setAllowHtml}
          onChange={setFonts}
          onThemeChange={setTheme}
          onSeedsChange={setSeeds}
          onNameColorChange={changeNameColor}
          screen={settings}
          onSection={openSettingsSection}
          onBack={backToSettingsIndex}
          onClose={closeSettings}
        />
      )}
      <div class="chat-layout" ref={animatedLayout}>
        {(narrow || menu) && (
          <Sidebar
            mobile={narrow}
            active={!settingsOpen && (!narrow || conversationListOpen)}
            heading={listHeading}
            state={state}
            selected={selected}
            peers={peers}
            preferences={chatListPreferences}
            markRead={markChatRead}
            choose={choose}
            openSettings={openSettings}
            toggleNotifications={() => {
              toggleNotifications().catch(reportUnexpectedError);
            }}
            notifications={notifications}
            logout={() => {
              logout().catch(reportUnexpectedError);
            }}
          />
        )}
        <DisplayNamesContext.Provider value={viewDisplayNames}>
          <main class="conversation" inert={conversationListOpen || infoOpen}>
            <ChatHeader
              heading={conversationHeading}
              infoButton={infoButton}
              onInfo={hasConversation ? openConversationInfo : undefined}
              onBack={narrow ? backToConversations : undefined}
              direct={direct}
              peer={peer}
              avatar={peer ? state.avatars?.[peer] : undefined}
              selected={selected}
              online={state.online}
              username={state.username}
              status={status}
            />
            <div class="history-notices" ref={historyNotices}>
              {preferenceSyncError && (
                <p role="status">{preferenceSyncError}</p>
              )}
              {(showJumpToUnread || showJumpToBottom) && (
                <div class="unread-bar" key={selected}>
                  <button
                    onClick={showJumpToUnread ? jumpToUnread : jumpToBottom}
                  >
                    {showJumpToUnread ? "Jump to unread ↓" : "Jump to bottom ↓"}
                  </button>
                </div>
              )}
            </div>
            {historyError && (
              <div class="history-error" role="alert">
                {historyError}
                <button onClick={() => retryHistory()}>Retry history</button>
              </div>
            )}
            <LibrarySourceContext.Provider
              value={room?.id ?? state.private_access[selected]?.id}
            >
              <MessageList
                notificationContext={state}
                messageBars={messageBars}
                avatars={state.avatars}
                motionScope={
                  state.private_access[selected]?.id ??
                  state.rooms.find((room) => room.name === selected)?.id ??
                  selected
                }
                revision={unread?.revision ?? 0}
                historyReady={historyReady}
                atBottom={atBottom}
                debug={commands.debug}
                allowHtml={allowHtml}
                latex={latex}
                permissions={commands.permissions}
                commands={commands.serverCommands}
                entries={entries}
                username={state.username}
                pending={pending}
                unreadBoundary={unreadBoundary}
                onReact={handleReact}
                onEdit={handleEdit}
                onReply={handleReply}
                onDelete={handleDelete}
                loadSequence={handleLoadSequence}
                virtualTimeline={virtualTimeline}
                historyElement={historyElement}
                end={end}
                onScroll={handleScroll}
              />
            </LibrarySourceContext.Provider>
            <div class="bot-progress-area" ref={activityArea}>
              {showBotStatus && (
                <BotProgress
                  activities={botActivities.filter(
                    (item) =>
                      item.conversation_id ===
                      (room?.id ?? state.private_access[selected]?.id),
                  )}
                />
              )}
            </div>
            <OutgoingPane
              items={commands.outgoing}
              selected={selected}
              draft={commands.draft}
              restore={commands.restoreOutgoing}
            />
            <Composer
              account={state.username}
              mediaUpload={commands.mediaUpload}
              canWrite={
                Boolean(selected) &&
                commands.permissions.includes("w:message.create")
              }
              minimumComposerHeight={minimumComposerHeight}
              actualComposerHeight={actualComposerHeight}
              hints={hints}
              activeHint={activeHint}
              replyTarget={replyTarget}
              input={input}
              alwaysSendWithEnter={alwaysSendWithEnter}
              draft={draft}
              pending={pending}
              startResize={startResize}
              moveResize={moveResize}
              endResize={endResize}
              resizeComposer={resizeComposer}
              acceptHint={acceptHint}
              cancelReply={() => setReplyTarget(null)}
              send={send}
              edit={edit}
              keydown={keydown}
              selectCaret={selectCaret}
            />
          </main>
        </DisplayNamesContext.Provider>
      </div>
      {infoOpen && (
        <DisplayNamesContext.Provider
          value={
            contact || peer ? (state.display_names ?? {}) : viewDisplayNames
          }
        >
          <ConversationInfo
            key={room?.id ?? state.private_access[selected]?.id ?? selected}
            heading={infoHeading}
            state={state}
            selected={infoSelected}
            room={contact ? undefined : room}
            peer={contact ?? peer}
            pinned={chatListPreferences.pinPosition(infoSelected) !== undefined}
            showNameColors={showNameColors}
            onPin={
              !contact || peers.includes(contact)
                ? () =>
                    chatListPreferences.change(
                      "pinned",
                      infoSelected,
                      chatListPreferences.pinPosition(infoSelected) ===
                        undefined,
                    )
                : undefined
            }
            onMessage={openDirectChat}
            onContact={openMemberContact}
            onBackToRoom={contact ? backToRoomInfo : undefined}
            page={room && infoContact && !contact ? undefined : infoPage}
            onOpenPage={openConversationInfoPage}
            onBack={backFromConversationInfoPage}
            onClose={closeConversationInfo}
            onExit={finishConversationExit}
            onCommand={commands.accountCommand}
            onNameColorChange={changeNameColor}
          />
        </DisplayNamesContext.Provider>
      )}
    </div>
  );
  return (
    <NameColorContext.Provider value={colors.current}>
      <DisplayNamesContext.Provider value={state.display_names ?? {}}>
        <UserCards state={state} onMessage={openDirectChat}>
          {view}
        </UserCards>
      </DisplayNamesContext.Provider>
    </NameColorContext.Provider>
  );
}
