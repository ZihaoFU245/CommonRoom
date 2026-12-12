import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import type { Snapshot } from "../api/protocol.ts";
import type { ConversationInfoPage } from "../components/ConversationInfo.tsx";
import { privatePeers } from "../features/conversation/console.ts";
import { mobileLayout } from "../features/preferences/inputFocus.ts";
import { animateNavigation } from "../features/preferences/navigationMotion.ts";
import {
  parseProfileScreen,
  type ProfilePage,
  type ProfileScreen,
} from "../features/preferences/profileRoute.ts";
import { useEvent } from "./useEvent.ts";

type MessageTextPage = {
  entry: number;
  view: string;
  messageId: string;
  text: string;
};

let messageTextEntry = 0;

function routeParams(hash = location.hash) {
  return new URLSearchParams(hash.slice(1));
}

function readChatRoute(params = routeParams()) {
  const info = params.get("info");
  const page = conversationInfoPage(info);
  const infoOpen = info === "1" || page !== undefined;
  return {
    room: params.get("room"),
    profile: parseProfileScreen(params.get("profile")),
    infoOpen,
    page,
    contact: infoOpen ? params.get("contact") : null,
  };
}

function routeUrl(params: URLSearchParams) {
  return params.size ? `#${params}` : location.pathname + location.search;
}

function historyEntry(): Record<string, unknown> {
  const entry: unknown = history.state;
  return entry && typeof entry === "object" ? { ...entry } : {};
}

function infoRoomEntry() {
  const room = historyEntry().commonroomInfoRoom;
  if (
    room &&
    typeof room === "object" &&
    "id" in room &&
    typeof room.id === "string" &&
    "route" in room &&
    (room.route === null || typeof room.route === "string")
  )
    return { id: room.id, route: room.route };
  return undefined;
}

function conversationInfoPage(
  value: string | null,
): ConversationInfoPage | undefined {
  return value === "notifications" ||
    value === "appearance" ||
    value === "media"
    ? value
    : undefined;
}

function profileDepth(screen: ProfileScreen | undefined) {
  return screen === undefined ? 0 : screen === "index" ? 1 : 2;
}

export function useChatNavigation({
  initial,
  state,
  beforeChoose,
  rememberPosition,
  focusConversationInput,
}: {
  initial: Snapshot;
  state: Snapshot;
  beforeChoose: (name: string, routeChanged: boolean) => void;
  rememberPosition: () => void;
  focusConversationInput: (afterInfo: boolean) => void;
}) {
  const [profile, setProfile] = useState(() => readChatRoute().profile);
  const profileOpen = profile !== undefined;
  const [narrow, setNarrow] = useState(() => matchMedia(mobileLayout).matches);
  const [mobileHome, setMobileHome] = useState(
    () => !routeParams().has("room"),
  );
  const conversationListOpen = narrow && mobileHome && !profileOpen;
  useEffect(() => {
    const media = matchMedia(mobileLayout);
    const update = () => {
      if (media.matches) setMobileHome(!routeParams().has("room"));
      setNarrow(media.matches);
    };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const [selected, setSelected] = useState(() => {
    const requested = readChatRoute().room ?? "";
    const peers = privatePeers(initial);
    return (requested.startsWith("@direct:") &&
      peers.includes(requested.slice(8))) ||
      initial.rooms.some((room) => room.name === requested)
      ? requested
      : (initial.rooms[0]?.name ?? (peers[0] ? `@direct:${peers[0]}` : ""));
  });
  const [infoView, setInfoView] = useState(() => {
    const route = readChatRoute();
    return route.infoOpen ? route.room : null;
  });
  const [infoPage, setInfoPage] = useState(() => readChatRoute().page);
  const [infoContact, setInfoContact] = useState(() => readChatRoute().contact);
  const [contactFromChat, setContactFromChat] = useState(
    () => historyEntry().commonroomChatContact === true,
  );
  const initialSelection = useRef(selected);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [draftPeers, setDraftPeers] = useState<string[]>([]);
  const room = state.rooms.find((item) => item.name === selected);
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
    hasConversation &&
    infoView === selected &&
    !conversationListOpen &&
    !profileOpen;
  function canOpenContact(name: string) {
    return (
      name === state.username ||
      name === peer ||
      state.users.includes(name) ||
      Boolean(room?.members.includes(name))
    );
  }
  const contact =
    infoContact && canOpenContact(infoContact) ? infoContact : null;
  const contactFromRoomInfo = Boolean(contact && room && !contactFromChat);
  const infoSelected = contact ? `@direct:${contact}` : selected;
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
    const params = routeParams();
    if (
      params.get("room") === selected ||
      (!params.has("room") && (narrow || selected === initialSelection.current))
    )
      return;
    if (!infoOpen && !(profileOpen && infoView === selected)) {
      params.delete("info");
      params.delete("contact");
    }
    if (selected) params.set("room", selected);
    else params.delete("room");
    const infoRoom = infoRoomEntry();
    history.replaceState(
      infoRoom && infoRoom.id === room?.id
        ? {
            ...historyEntry(),
            commonroomInfoRoom: { ...infoRoom, route: selected },
          }
        : history.state,
      "",
      routeUrl(params),
    );
  }, [selected, narrow, infoOpen, infoView, profileOpen, room?.id]);
  const [messageText, setMessageText] = useState<MessageTextPage>();
  const activeMessageText =
    hasConversation &&
    !conversationListOpen &&
    !infoOpen &&
    !profileOpen &&
    messageText?.view === selected
      ? messageText
      : undefined;
  const lastMessageText = useRef<MessageTextPage>();
  const traversedHash = useRef<string>();
  const historyTimer = useRef<number>();
  const pendingRoomChoice = useRef(false);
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
  const openMessageText = useEvent((messageId: string, text: string) => {
    if (!hasConversation || activeMessageText) return;
    const params = routeParams();
    if (params.get("room") !== selected) {
      // The desktop default can open without a room in the URL. Keep the
      // underlying conversation addressable if the layout changes before Back.
      params.set("room", selected);
      history.replaceState(history.state, "", routeUrl(params));
    }
    const page = { entry: ++messageTextEntry, view: selected, messageId, text };
    history.pushState(
      { ...historyEntry(), commonroomMessageText: page.entry },
      "",
    );
    lastMessageText.current = page;
    setMessageText(page);
  });
  function closeMessageText() {
    goBack(1, () => {
      const entry = historyEntry();
      delete entry.commonroomMessageText;
      history.replaceState(entry, "");
      setMessageText(undefined);
    });
  }
  function profileHistoryDepth() {
    const depth = historyEntry().commonroomProfileDepth;
    return depth === 1 || depth === 2 ? depth : 0;
  }
  function writeProfile(
    screen: ProfileScreen | undefined,
    depth: 0 | 1 | 2,
    replace = false,
  ) {
    const params = routeParams();
    if (screen) params.set("profile", screen);
    else params.delete("profile");
    const entry = { ...historyEntry(), commonroomProfileDepth: depth };
    if (replace) history.replaceState(entry, "", routeUrl(params));
    else history.pushState(entry, "", routeUrl(params));
  }
  function openProfile() {
    if (!profileOpen) {
      writeProfile("index", 1);
      animateNavigation(narrow ? "forward" : undefined, () =>
        setProfile("index"),
      );
    } else if (profile !== "index") backToProfile();
  }
  function openProfilePage(screen: ProfilePage) {
    if (profile === screen) return;
    if (!profileOpen) writeProfile("index", 1);
    const depth = profileHistoryDepth();
    writeProfile(screen, depth ? 2 : 0, depth !== 1);
    animateNavigation(narrow ? "forward" : undefined, () => setProfile(screen));
  }
  const backToProfile = useEvent(() => {
    const fallback = () => {
      writeProfile("index", 0, true);
      animateNavigation(narrow ? "back" : undefined, () => setProfile("index"));
    };
    if (profileHistoryDepth() === 2) goBack(1, fallback);
    else fallback();
  });
  function closeProfile() {
    const depth = profileHistoryDepth();
    const closeInfo = !narrow && routeParams().has("info");
    const infoDepth = closeInfo ? conversationInfoHistoryDepth() : 0;
    const fallback = () => {
      if (closeInfo) {
        const params = routeParams();
        params.delete("profile");
        clearConversationInfo(params, {
          ...historyEntry(),
          commonroomProfileDepth: 0,
        });
      } else {
        writeProfile(undefined, 0, true);
      }
      animateNavigation(narrow ? "back" : undefined, () =>
        setProfile(undefined),
      );
    };
    if (depth && (!closeInfo || infoDepth)) goBack(depth + infoDepth, fallback);
    else fallback();
  }

  function showConversationInfo(contact: string | null) {
    const params = routeParams();
    if (room) {
      history.replaceState(
        {
          ...historyEntry(),
          commonroomInfoRoom: { id: room.id, route: params.get("room") },
        },
        "",
      );
    }
    params.set("room", selected);
    params.set("info", "1");
    if (contact) params.set("contact", contact);
    else params.delete("contact");
    history.pushState(
      {
        ...historyEntry(),
        commonroomFromConversation: true,
        commonroomFromInfo: false,
        commonroomFromRoomInfo: false,
        commonroomChatContact: contact !== null,
        commonroomInfoRoom: room ? { id: room.id, route: selected } : null,
      },
      "",
      `#${params}`,
    );
    setInfoPage(undefined);
    setInfoContact(contact);
    setContactFromChat(contact !== null);
    setInfoView(selected);
  }
  function openConversationInfo() {
    showConversationInfo(null);
  }
  function openChatContact(name: string) {
    if (!hasConversation || !canOpenContact(name)) return false;
    showConversationInfo(name);
    return true;
  }
  function openMemberContact(name: string) {
    const params = routeParams();
    params.set("contact", name);
    history.pushState(
      {
        ...historyEntry(),
        commonroomFromRoomInfo: true,
        commonroomChatContact: false,
      },
      "",
      `#${params}`,
    );
    setInfoContact(name);
    setContactFromChat(false);
  }
  function backToRoomInfo() {
    const fallback = () => {
      const params = routeParams();
      params.delete("contact");
      history.replaceState(
        { ...historyEntry(), commonroomFromRoomInfo: false },
        "",
        `#${params}`,
      );
      setInfoContact(null);
    };
    if (historyEntry().commonroomFromRoomInfo === true) goBack(1, fallback);
    else fallback();
  }
  function openConversationInfoPage(page: ConversationInfoPage) {
    const params = routeParams();
    params.set("info", page);
    history.pushState(
      { ...historyEntry(), commonroomFromInfo: true },
      "",
      `#${params}`,
    );
    setInfoPage(page);
  }
  function backFromConversationInfoPage() {
    const fallback = () => {
      const params = routeParams();
      params.set("info", "1");
      history.replaceState(
        { ...historyEntry(), commonroomFromInfo: false },
        "",
        `#${params}`,
      );
      setInfoPage(undefined);
    };
    if (historyEntry().commonroomFromInfo === true) goBack(1, fallback);
    else fallback();
  }
  const finishConversationExit = useEvent((roomId: string) => {
    if (!infoOpen || room?.id !== roomId) return;
    const params = routeParams();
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
        ...historyEntry(),
        commonroomFromList: false,
        commonroomFromConversation: false,
        commonroomFromInfo: false,
        commonroomInfoRoom: null,
      },
      "",
      routeUrl(params),
    );
    setInfoView(null);
    setInfoPage(undefined);
    setInfoContact(null);
    if (narrow) setMobileHome(true);
    else setSelected(next);
  });
  function clearConversationInfo(
    params = routeParams(),
    entry = historyEntry(),
  ) {
    params.delete("info");
    params.delete("contact");
    history.replaceState(
      {
        ...entry,
        commonroomFromConversation: false,
        commonroomFromInfo: false,
        commonroomFromRoomInfo: false,
      },
      "",
      routeUrl(params),
    );
    setInfoView(null);
    setInfoPage(undefined);
    setInfoContact(null);
  }
  function conversationInfoHistoryDepth() {
    const entry = historyEntry();
    if (entry.commonroomFromConversation !== true) return 0;
    return (
      1 +
      Number(entry.commonroomFromInfo === true) +
      Number(entry.commonroomFromRoomInfo === true)
    );
  }
  function closeConversationInfo() {
    const depth = conversationInfoHistoryDepth();
    if (depth) goBack(depth, clearConversationInfo);
    else clearConversationInfo();
  }
  // Browser traversal restores the destination and only replaces legacy or renamed routes.
  const restoreSelection = useEvent((event: Event) => {
    pendingRoomChoice.current = false;
    const appTraversal = historyTimer.current !== undefined;
    window.clearTimeout(historyTimer.current);
    historyTimer.current = undefined;
    const hash = location.hash;
    const duplicate =
      event.type === "hashchange" && traversedHash.current === hash;
    traversedHash.current = event.type === "popstate" ? hash : undefined;
    if (duplicate) return;
    const params = routeParams(hash);
    let room = params.get("room");
    const infoRoom = infoRoomEntry();
    if (event.type === "popstate" && infoRoom && infoRoom.route === room) {
      const current = state.rooms.find(({ id }) => id === infoRoom.id)?.name;
      if (current && current !== (room ?? initialSelection.current)) {
        room = current;
        params.set("room", current);
        history.replaceState(
          {
            ...historyEntry(),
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
      history.replaceState(history.state, "", routeUrl(params));
    }
    const route = readChatRoute(params);
    const nextProfile = route.profile;
    const home = !room;
    const requested = room || initialSelection.current;
    const hasRequested =
      state.rooms.some((room) => room.name === requested) ||
      (requested.startsWith("@direct:") && peers.includes(requested.slice(8)));
    const lastText = lastMessageText.current;
    const nextMessageText =
      hasRequested &&
      lastText?.view === requested &&
      historyEntry().commonroomMessageText === lastText.entry
        ? lastText
        : undefined;
    const opensChatContact = Boolean(
      route.contact && historyEntry().commonroomChatContact === true,
    );
    const restore = () => {
      setMessageText(nextMessageText);
      setProfile(nextProfile);
      setMobileHome(home);
      setInfoView(room && hasRequested && route.infoOpen ? room : null);
      setInfoPage(route.page);
      setInfoContact(route.contact);
      setContactFromChat(opensChatContact);
      if ((!narrow || !home) && hasRequested && requested !== selected) {
        rememberPosition();
        setSelected(requested);
      }
    };
    const depthChange = profileDepth(nextProfile) - profileDepth(profile);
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
  function choose(
    name: string,
    { focusComposer = true }: { focusComposer?: boolean } = {},
  ) {
    const routeChanged =
      name !== selected ||
      conversationListOpen ||
      infoOpen ||
      profileOpen ||
      Boolean(messageText);
    beforeChoose(name, routeChanged);
    // Keep history changes inside the user gesture. Only the view update
    // waits for a transition snapshot.
    if (routeChanged) {
      const params = routeParams();
      params.set("room", name);
      params.delete("info");
      params.delete("contact");
      params.delete("profile");
      const entry = {
        ...historyEntry(),
        commonroomMessageText: undefined,
        commonroomFromList: conversationListOpen,
        commonroomFromConversation: false,
        commonroomFromInfo: false,
        commonroomFromRoomInfo: false,
        commonroomProfileDepth: 0,
        commonroomInfoRoom: null,
      };
      if (pendingRoomChoice.current)
        history.replaceState(entry, "", routeUrl(params));
      else history.pushState(entry, "", routeUrl(params));
      pendingRoomChoice.current = true;
    }
    const select = () => {
      pendingRoomChoice.current = false;
      rememberPosition();
      setMessageText(undefined);
      setMobileHome(false);
      setProfile(undefined);
      setInfoView(null);
      setInfoPage(undefined);
      setInfoContact(null);
      setSelected(name);
    };
    animateNavigation(
      narrow && (conversationListOpen || selected !== name)
        ? "forward"
        : undefined,
      select,
    );
    if (focusComposer) focusConversationInput(infoOpen || profileOpen);
  }
  function backToConversations() {
    if (historyEntry().commonroomFromList === true)
      goBack(1, showConversationList);
    else showConversationList();
  }
  function showConversationList() {
    const params = routeParams();
    params.delete("room");
    history.replaceState(
      { ...historyEntry(), commonroomFromList: false },
      "",
      routeUrl(params),
    );
    animateNavigation("back", () => setMobileHome(true));
  }
  function renameSelection(view: string, renamedView: string) {
    setSelected(renamedView);
    setInfoView((openView) => (openView === view ? renamedView : openView));
  }

  function openDirectChat(name: string) {
    setDraftPeers((peers) => (peers.includes(name) ? peers : [...peers, name]));
    choose(`@direct:${name}`);
  }

  return {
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
    messageText: activeMessageText,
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
  };
}
