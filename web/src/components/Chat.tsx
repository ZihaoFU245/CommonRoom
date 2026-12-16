import type { SelectionExcerpt } from "../features/conversation/selectionReply.ts";
import { saveAccountPreferences } from "../features/preferences/account.ts";
import {
  clientMetricClock,
  recordFirstChat,
  setClientDisplayScope,
} from "../api/clientMetrics.ts";
import { readStorage, writeStorage } from "../api/browserStorage.ts";
import { useChatListPreferences } from "../hooks/useChatListPreferences.ts";
import { ContactInfoContext } from "./ContactInfoTrigger.tsx";
import { resolveDisplayNames } from "../features/preferences/displayNames.ts";
import { serverBaseUrl } from "../api/server.ts";
import { DisplayNamesContext } from "./DisplayNamesContext.ts";
import { usePreferenceSync } from "../hooks/usePreferenceSync.ts";
import { controlMotion } from "../features/preferences/motion.ts";
import { useChatNavigation } from "../hooks/useChatNavigation.ts";
import type { useAppUpdate } from "../hooks/useAppUpdate.ts";
import { useServerCompatibility } from "../hooks/useServerCompatibility.ts";
import { useLocalConsole } from "../hooks/useLocalConsole.ts";
import { useCommands } from "../hooks/useCommands.ts";
import { useReadTracking } from "../hooks/useReadTracking.ts";
import { useHistoryNoticeMotion } from "../hooks/useHistoryNoticeMotion.ts";
import { useHistoryPaging } from "../hooks/useHistoryPaging.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import { timelineAtBottom } from "../features/conversation/timelineScroll.ts";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useMemo,
} from "preact/hooks";
import { lazy, Suspense } from "preact/compat";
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
import { SidebarResizeHandle } from "./SidebarResizeHandle.tsx";
import { ChatHeader, ConversationBackButton } from "./ChatHeader.tsx";
import { OutgoingPane } from "./OutgoingPane.tsx";
import { AppErrorBoundary } from "./AppErrorBoundary.tsx";
import { PickerIcon } from "./PickerIcon.tsx";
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
import { handleAppLaunches } from "../features/preferences/appLaunch.ts";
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

const ConversationInfo = lazy(() =>
  import("./ConversationInfo.tsx").then(({ ConversationInfo }) => ({
    default: ConversationInfo,
  })),
);
const UserProfile = lazy(() =>
  import("./UserProfile.tsx").then(({ UserProfile }) => ({
    default: UserProfile,
  })),
);

export function Chat({
  initial,
  cached = false,
  appUpdate,
  onLogout,
  appearance,
}: {
  initial: Snapshot;
  cached?: boolean;
  appUpdate: ReturnType<typeof useAppUpdate>;
  onLogout: (reason?: "remote" | "expired") => void;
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
  const {
    state,
    currentState,
    status,
    socket,
    botCommandVersions,
    botCommandsAvailable,
    botCommandsGeneration,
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
            renameSelection(view, renamedView);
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
          selected: covered || messageText ? "" : selectedRef.current,
          open: (view) => {
            window.focus();
            if (narrow || covered || messageText)
              choose(view, { focusComposer: false });
            else setSelected(view);
          },
        }),
      onResult: (data) => commands.receive(data),
      onDisconnect: () => commands.disconnect(),
      whenIdle: (callback) => commands.whenIdle(callback),
    },
    showNameColors,
    cached,
  );
  const compatibility = useServerCompatibility();
  const {
    selected,
    selectedRef,
    setSelected,
    renameSelection,
    room,
    direct,
    peer,
    peers,
    narrow,
    mobileHome,
    conversationListOpen,
    profile,
    profileOpen,
    openProfile,
    openProfilePage,
    backToProfile,
    closeProfile,
    messageText,
    openMessageText,
    closeMessageText,
    hasConversation,
    infoOpen,
    infoView,
    infoPage,
    infoContact,
    contact,
    contactFromRoomInfo,
    infoSelected,
    choose,
    backToConversations,
    openDirectChat,
    openConversationInfo,
    openChatContact,
    openMemberContact,
    backToRoomInfo,
    openConversationInfoPage,
    backFromConversationInfoPage,
    closeConversationInfo,
    finishConversationExit,
  } = useChatNavigation({
    initial,
    state,
    beforeChoose(name, routeChanged) {
      clearChatUnread(name);
      if (routeChanged) {
        const started = clientMetricClock();
        if (started !== undefined) displaySelection.current = { name, started };
      }
    },
    rememberPosition: () => rememberPosition(),
    focusConversationInput(afterInfo) {
      if (afterInfo) requestAnimationFrame(() => focusControl(input.current));
      else focusControl(input.current);
    },
  });
  const [menu, setMenu] = useState(() => {
    const saved = readStorage("commonroom-sidebar-open");
    if (saved === "true" || saved === "false") return saved === "true";
    return true;
  });
  useEffect(() => {
    writeStorage("commonroom-sidebar-open", String(menu));
  }, [menu]);
  const covered = infoOpen || profileOpen;
  const paneTitle = profileOpen ? "Profile & Settings" : "Conversation Info";
  const settingsButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const conversationHeading = useRef<HTMLHeadingElement>(null);
  const infoHeading = useRef<HTMLHeadingElement>(null);
  const infoButton = useRef<HTMLButtonElement>(null);
  const profileHeading = useRef<HTMLHeadingElement>(null);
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
  const shell = useRef<HTMLDivElement>(null);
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
  const infoBackdrop = useRef<HTMLButtonElement>(null);
  const sidePanel = useRef<HTMLDivElement>(null);
  const focusPanePlaceholder = useEvent((element: HTMLButtonElement | null) => {
    focusControl(element, { preventScroll: true });
  });
  const closePane = useEvent(() => {
    if (profileOpen) closeProfile();
    else closeConversationInfo();
  });
  const dismissPane = useEvent(() => {
    const backdrop = infoBackdrop.current;
    const panel = sidePanel.current;
    if (
      !backdrop ||
      !panel ||
      !backdrop.checkVisibility() ||
      !matchMedia("(prefers-reduced-motion: no-preference)").matches
    ) {
      closePane();
      return;
    }
    if (panel.inert) return;
    panel.inert = true;
    const style = getComputedStyle(panel);
    const slide = panel.animate(
      [
        { transform: style.transform, opacity: style.opacity },
        { transform: "translateX(100%)", opacity: 0 },
      ],
      { ...controlMotion, fill: "forwards" },
    );
    backdrop.animate(
      [{ opacity: getComputedStyle(backdrop).opacity }, { opacity: 0 }],
      { ...controlMotion, fill: "forwards" },
    );
    void slide.finished.then(
      () => {
        if (panel === sidePanel.current) closePane();
      },
      () => {},
    );
  });
  useEffect(() => {
    if (messageText || (!covered && (narrow || !menu))) return;
    const close = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog:modal")
      ) {
        if (covered) {
          event.preventDefault();
          if (profile && profile !== "index") backToProfile();
          else dismissPane();
        } else closeMenu();
      }
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [narrow, menu, covered, profile, backToProfile, dismissPane, messageText]);
  const desiredRoom = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const historyElement = useRef<HTMLElement>(null);
  const textPageBack = useRef<HTMLButtonElement>(null);
  const textPageOrigin = useRef<typeof messageText>(undefined);
  useLayoutEffect(() => {
    const origin = textPageOrigin.current;
    textPageOrigin.current = messageText;
    if (messageText) {
      focusControl(textPageBack.current, { preventScroll: true });
    } else if (origin && !conversationListOpen && !covered) {
      const history = historyElement.current;
      const row = document.getElementById(`message-${origin.messageId}`);
      focusControl(
        origin.view === selected &&
          row?.tabIndex === 0 &&
          history?.contains(row)
          ? row
          : history,
        { preventScroll: true },
      );
    }
  }, [messageText, conversationListOpen, covered, selected]);
  const handleSelectText = useEvent((message: Message) =>
    openMessageText(message.id, message.text),
  );

  const backdropTouchY = useRef<number>();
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
  const {
    notifications,
    notificationsRef,
    toggleNotifications,
    setMuted,
    applyShortcut,
  } = useChatNotifications(append);
  const openSettings = useEvent(openProfile);
  useEffect(
    () => handleAppLaunches(window, applyShortcut, openSettings),
    [applyShortcut, openSettings],
  );

  const preferenceSyncError = usePreferenceSync(state);
  const chatListPreferences = useChatListPreferences(state);
  const clearChatUnread = chatListPreferences.clearUnread;
  const pendingChatReads = useRef(new Map<string, Promise<void>>());
  const sidebarNotifications = useEvent(() => {
    toggleNotifications().catch(reportUnexpectedError);
  });
  const sidebarLogout = useEvent(() => {
    logout().catch(reportUnexpectedError);
  });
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
    if (!conversationListOpen && !profileOpen && infoView !== selected)
      clearChatUnread(selected);
  }, [selected, conversationListOpen, clearChatUnread, infoView, profileOpen]);
  const [showBotStatus, setShowBotStatus] = useBotStatus(
    state.account_access.id,
    state.bot_status_preference === true,
  );
  const contactTrigger = useRef<HTMLElement>();
  const showChatContact = useEvent((name: string, anchor: HTMLElement) => {
    if (openChatContact(name)) contactTrigger.current = anchor;
  });
  const previousPane = useRef({ infoOpen: false, profileOpen: false });
  useLayoutEffect(() => {
    const previous = previousPane.current;
    previousPane.current = { infoOpen, profileOpen };
    if (profileOpen || infoOpen) return;
    if (previous.profileOpen) {
      const trigger = settingsButton.current;
      if (trigger?.checkVisibility())
        focusControl(trigger, { preventScroll: true });
    } else if (previous.infoOpen) {
      const trigger = contactTrigger.current;
      contactTrigger.current = undefined;
      if (!conversationListOpen)
        focusControl(trigger?.isConnected ? trigger : infoButton.current, {
          preventScroll: true,
        });
    }
  }, [infoOpen, profileOpen, conversationListOpen]);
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
  const botConversationEntries = useMemo(
    () =>
      [
        ...state.rooms.map(
          (item) => `${item.id}\x1f${item.members.join("\0")}`,
        ),
        ...Object.entries(state.private_access).map(
          ([view, access]) => `${access.id}\x1f${view}`,
        ),
      ].join("\x1e"),
    [state.rooms, state.private_access],
  );
  const botConversations = useMemo(() => {
    const map = new Map<string, string>();
    if (!botConversationEntries) return map;
    for (const pair of botConversationEntries.split("\x1e")) {
      const split = pair.indexOf("\x1f");
      if (split !== -1) map.set(pair.slice(0, split), pair.slice(split + 1));
    }
    return map;
  }, [botConversationEntries]);
  const commands = useCommands({
    setNotificationsMuted: setMuted,
    openNotificationSettings: () => openProfilePage("notifications"),

    botCommands: useBotCommands(
      room?.id ?? state.private_access[selected]?.id,
      botCommandVersions,
      `${state.account_access.id}:${state.sync?.instance ?? ""}:${state.policy_revision}`,
      botConversations,
      status === "online",
      botCommandsAvailable,
      botCommandsGeneration,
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
  const saveDraftOnPageHide = useEvent(commands.saveDraftForReload);
  useEffect(() => {
    window.addEventListener("pagehide", saveDraftOnPageHide);
    return () => window.removeEventListener("pagehide", saveDraftOnPageHide);
  }, [saveDraftOnPageHide]);
  const {
    composerDraft,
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
  } = useComposerResize(fonts.chat, input, composerDraft);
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
    status === "offline" || status === "reconnecting",
  );
  const displaySelection = useRef<{ name: string; started: number }>();
  const displayStart = useRef<number>();
  const conversationDisplayed =
    !conversationListOpen &&
    !covered &&
    !messageText &&
    (Boolean(room) || direct);
  useLayoutEffect(() => {
    if (!conversationDisplayed) return;
    const pending = displaySelection.current;
    displayStart.current =
      pending?.name === selected ? pending.started : undefined;
    displaySelection.current = undefined;
    setClientDisplayScope(
      "conversation",
      displayStart.current ?? performance.now(),
    );
    return () => setClientDisplayScope("conversation");
  }, [selected, conversationDisplayed, room?.id]);
  useLayoutEffect(() => {
    if (!conversationDisplayed || !historyReady) return;
    return recordFirstChat(
      displayStart.current,
      cached ? serverBaseUrl() : undefined,
    );
  }, [selected, conversationDisplayed, room?.id, historyReady, cached]);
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
    conversationCovered: covered || Boolean(messageText),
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
    commands.leaveSelectionEdit();
    setReplyTarget({ ...message, view: selected });
    focusControl(input.current);
  });
  const handleSelectionReply = useEvent(
    (message: Message, excerpt: SelectionExcerpt) => {
      commands.addSelectionReply({
        id: message.id,
        sequence: message.sequence,
        from: message.from,
        ...excerpt,
      });
    },
  );
  const handleLoadSequence = useEvent(loadSequence);
  const [mediaJump, setMediaJump] = useState<{
    view: string;
    sequence: number;
  }>();
  const finishMediaJump = useEvent(() => setMediaJump(undefined));
  const previousScroll = useRef<{
    view: string;
    top: number;
    extent: number;
  } | null>(null);
  const scrollInput = useRef<{ view: string; time: number }>();
  const noteScrollInput = useEvent(() => {
    scrollInput.current = { view: selected, time: performance.now() };
  });
  const handleScroll = useEvent(() => {
    const element = historyElement.current;
    const scrolling = virtualTimeline.current?.isScrolling?.() ?? false;
    if (element) {
      const previous =
        previousScroll.current?.view === selected
          ? previousScroll.current
          : null;
      const extent = element.scrollHeight - element.clientHeight;
      const following = atBottom.current === true;
      const input = scrollInput.current;
      const userScrolling =
        input?.view === selected && performance.now() - input.time < 250;
      const bottom =
        !scrolling && timelineAtBottom(element, following, previous?.top);
      // A preview can resize after the browser queues a scroll event for the
      // old bottom. Preserve following across that reflow unless the user moved.
      const reflow =
        !scrolling &&
        !bottom &&
        following &&
        !userScrolling &&
        previous !== null &&
        previous.extent !== extent;
      atBottom.current = bottom || reflow;
      previousScroll.current = {
        view: selected,
        top: element.scrollTop,
        extent,
      };
      if (reflow) virtualTimeline.current?.scrollToBottom?.();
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
  async function changeNameColor(color: NameColor | null, room: string | null) {
    await api.color(color, room);
  }
  const settingsProps = {
    state,
    aliases: commands.aliases,
    onSaveAlias: commands.saveAliasMapping,
    onRemoveAlias: commands.removeAliasMapping,
    fonts,
    theme,
    seeds,
    markdown: commands.markdown,
    onMarkdownChange: commands.changeMarkdown,
    alwaysSendWithEnter,
    onAlwaysSendWithEnterChange: setAlwaysSendWithEnter,
    latex,
    onLatexChange: setLatex,
    nameColors: showNameColors,
    onNameColorsChange: setShowNameColors,
    messageBarOpacity,
    onMessageBarOpacityChange: setMessageBarOpacity,
    messageBars,
    onMessageBarsChange: setMessageBars,
    nameBorders,
    onNameBordersChange: setNameBorders,
    showBotStatus,
    onShowBotStatusChange: setShowBotStatus,
    allowHtml,
    onAllowHtmlChange: setAllowHtml,
    onChange: setFonts,
    onThemeChange: setTheme,
    onSeedsChange: setSeeds,
    onNameColorChange: changeNameColor,
  };
  function panePlaceholder(failed: boolean) {
    return (
      <section class="conversation conversation-info" aria-label={paneTitle}>
        <header class="conversation-info-header">
          <button
            type="button"
            aria-label={
              profileOpen ? "Close profile" : "Close conversation info"
            }
            ref={focusPanePlaceholder}
            onClick={dismissPane}
          >
            <PickerIcon name="close" />
          </button>
          <h1>{paneTitle}</h1>
        </header>
        <div class="conversation-info-scroll conversation-settings-page">
          {failed ? (
            <p role="alert">
              This page couldn’t be displayed. Reload to retry.
            </p>
          ) : (
            <p role="status">Loading…</p>
          )}
        </div>
      </section>
    );
  }
  const view = (
    <div
      class={`chat-shell ${!narrow && menu ? "navigation-open" : ""} ${conversationListOpen ? "mobile-conversation-list" : ""} ${messageBars ? "show-message-bars" : ""} ${nameBorders ? "show-name-borders" : ""}`}
      ref={shell}
      style={{ "--message-bar-opacity": `${messageBarOpacity}%` }}
    >
      {!narrow && !messageText && (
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
      {!messageText && commands.deleteConfirmation && (
        <DeleteConfirmation
          kind={commands.deleteConfirmation}
          onCancel={commands.cancelDelete}
          onConfirm={commands.confirmDelete}
        />
      )}
      <div
        class="chat-layout"
        ref={animatedLayout}
        inert={Boolean(messageText)}
      >
        {(narrow || menu) && (
          <Sidebar
            mobile={narrow}
            active={!narrow || conversationListOpen}
            status={status}
            heading={listHeading}
            state={state}
            selected={selected}
            peers={peers}
            preferences={chatListPreferences}
            markRead={markChatRead}
            choose={choose}
            openProfile={openProfile}
            profileOpen={profileOpen}
            settingsButton={settingsButton}
            updateUnread={
              !compatibility.waiting &&
              !compatibility.warning &&
              appUpdate.available
            }
            compatibilityWarning={
              conversationListOpen && !covered
                ? compatibility.warning
                : undefined
            }
            toggleNotifications={sidebarNotifications}
            notifications={notifications}
            logout={sidebarLogout}
          />
        )}
        <div class="conversation-pane" data-compact={narrow || undefined}>
          <DisplayNamesContext.Provider value={viewDisplayNames}>
            <main
              class="conversation"
              inert={conversationListOpen || covered}
              data-info-covered={covered || undefined}
            >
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
              {!conversationListOpen && !covered && compatibility.warning && (
                <p class="server-compatibility-warning" role="status">
                  {compatibility.warning}
                </p>
              )}
              <div class="history-notices" ref={historyNotices}>
                {preferenceSyncError && (
                  <p role="status">{preferenceSyncError}</p>
                )}
                {!covered && (showJumpToUnread || showJumpToBottom) && (
                  <div class="unread-bar" key={selected}>
                    <button
                      onClick={showJumpToUnread ? jumpToUnread : jumpToBottom}
                    >
                      {showJumpToUnread
                        ? "Jump to unread ↓"
                        : "Jump to bottom ↓"}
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
                  entries={entries}
                  username={state.username}
                  pending={pending}
                  unreadBoundary={unreadBoundary}
                  onReact={handleReact}
                  onEdit={handleEdit}
                  onReply={handleReply}
                  onSelectReply={
                    conversationDisplayed ? handleSelectionReply : undefined
                  }
                  onDelete={handleDelete}
                  onSelectText={handleSelectText}
                  loadSequence={handleLoadSequence}
                  mediaJump={
                    conversationDisplayed && mediaJump?.view === selected
                      ? mediaJump
                      : undefined
                  }
                  onMediaJumpHandled={finishMediaJump}
                  virtualTimeline={virtualTimeline}
                  historyElement={historyElement}
                  end={end}
                  onScroll={handleScroll}
                  onScrollInput={noteScrollInput}
                />
              </LibrarySourceContext.Provider>
              <div class="bot-progress-area" ref={activityArea}>
                {showBotStatus && (
                  <BotProgress
                    canInterrupt={commands.permissions.includes(
                      "w:message.create",
                    )}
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
                hasSelectionReplies={Boolean(commands.selectionReplies?.length)}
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
                selectionReplies={commands.selectionReplies}
                activeReply={commands.activeReply}
                cancelSelectionEdit={commands.cancelSelectionEdit}
                editSelectionReply={commands.editSelectionReply}
                removeSelectionReply={commands.removeSelectionReply}
                input={input}
                alwaysSendWithEnter={alwaysSendWithEnter}
                draft={composerDraft}
                commandDraft={commands.commandDraft}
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
          {covered && (
            <>
              <button
                class="conversation-info-backdrop"
                ref={infoBackdrop}
                type="button"
                aria-label={
                  profileOpen ? "Dismiss profile" : "Dismiss conversation info"
                }
                tabIndex={-1}
                onClick={dismissPane}
                onWheel={(event) => {
                  const history = historyElement.current;
                  if (!history || event.ctrlKey || event.deltaY === 0) return;
                  event.preventDefault();
                  const unit =
                    event.deltaMode === WheelEvent.DOM_DELTA_PAGE
                      ? history.clientHeight
                      : event.deltaMode === WheelEvent.DOM_DELTA_LINE
                        ? parseFloat(getComputedStyle(history).lineHeight) || 16
                        : 1;
                  history.scrollTop += event.deltaY * unit;
                }}
                onTouchStart={(event) => {
                  backdropTouchY.current =
                    event.touches.length === 1
                      ? event.touches[0]?.clientY
                      : undefined;
                }}
                onTouchMove={(event) => {
                  const history = historyElement.current;
                  const previousY = backdropTouchY.current;
                  const touch = event.touches[0];
                  if (
                    !history ||
                    !touch ||
                    previousY === undefined ||
                    event.touches.length !== 1
                  )
                    return;
                  event.preventDefault();
                  const y = touch.clientY;
                  history.scrollTop += previousY - y;
                  backdropTouchY.current = y;
                }}
              />
              <div class="conversation-panel" ref={sidePanel}>
                <AppErrorBoundary
                  scope={
                    profile
                      ? `Profile (${profile})`
                      : `Conversation Info (${infoPage ?? "overview"})`
                  }
                  resetKey={
                    profile
                      ? `profile:${profile}`
                      : `info:${infoSelected}:${infoPage ?? ""}`
                  }
                  fallback={panePlaceholder(true)}
                >
                  <Suspense fallback={panePlaceholder(false)}>
                    {profile ? (
                      <UserProfile
                        {...settingsProps}
                        heading={profileHeading}
                        screen={profile}
                        appUpdate={
                          compatibility.waiting || compatibility.warning
                            ? undefined
                            : {
                                ...appUpdate,
                                refresh: () =>
                                  appUpdate.refresh(
                                    commands.saveDraftForReload,
                                  ),
                              }
                        }
                        compatibilityWarning={compatibility.warning}
                        onOpenPage={openProfilePage}
                        onBack={backToProfile}
                        onClose={dismissPane}
                      />
                    ) : (
                      <DisplayNamesContext.Provider
                        value={
                          contact || peer
                            ? (state.display_names ?? {})
                            : viewDisplayNames
                        }
                      >
                        <ConversationInfo
                          key={
                            room?.id ??
                            state.private_access[selected]?.id ??
                            selected
                          }
                          heading={infoHeading}
                          state={state}
                          selected={infoSelected}
                          room={contact ? undefined : room}
                          peer={contact ?? peer}
                          pinned={
                            chatListPreferences.pinPosition(infoSelected) !==
                            undefined
                          }
                          showNameColors={showNameColors}
                          allowHtml={allowHtml}
                          onPin={
                            infoSelected.startsWith("@direct:") &&
                            !state.private_access[infoSelected]
                              ? () =>
                                  saveAccountPreferences(() =>
                                    api.pinContact(infoSelected.slice(8)),
                                  )
                              : () =>
                                  chatListPreferences.change(
                                    "pinned",
                                    infoSelected,
                                    chatListPreferences.pinPosition(
                                      infoSelected,
                                    ) === undefined,
                                  )
                          }
                          onMessage={openDirectChat}
                          onContact={openMemberContact}
                          onBackToRoom={
                            contactFromRoomInfo ? backToRoomInfo : undefined
                          }
                          page={
                            room && infoContact && !contact
                              ? undefined
                              : infoPage
                          }
                          onOpenPage={openConversationInfoPage}
                          onBack={backFromConversationInfoPage}
                          onClose={dismissPane}
                          onJumpToMessage={(sequence) => {
                            setMediaJump({ view: selected, sequence });
                            dismissPane();
                          }}
                          onExit={finishConversationExit}
                          onNameColorChange={changeNameColor}
                        />
                      </DisplayNamesContext.Provider>
                    )}
                  </Suspense>
                </AppErrorBoundary>
              </div>
            </>
          )}
        </div>
      </div>
      {!narrow && !messageText && (
        <SidebarResizeHandle shell={shell} hidden={!menu} />
      )}
      {messageText && (
        <main class="message-text-page" aria-label="Message text">
          <ConversationBackButton
            label="Back to conversation"
            onBack={closeMessageText}
            buttonRef={textPageBack}
          />
          <div class="message-text-source" dir="auto">
            {messageText.text}
          </div>
        </main>
      )}
    </div>
  );
  return (
    <NameColorContext.Provider value={colors.current}>
      <DisplayNamesContext.Provider value={state.display_names ?? {}}>
        <ContactInfoContext.Provider value={showChatContact}>
          {view}
        </ContactInfoContext.Provider>
      </DisplayNamesContext.Provider>
    </NameColorContext.Provider>
  );
}
