import type { LocalOutput } from "../features/conversation/console.ts";
import type { VirtualTimelineHandle } from "./useVirtualTimeline.ts";
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Message, Unread } from "../api/protocol.ts";
import { useEvent } from "./useEvent.ts";
import { api } from "../api/client.ts";
import { visibleReadPosition } from "../features/conversation/unread.ts";
import {
  bottomShortcut,
  UnreadJumpTargets,
  retainedJumpSequence,
  readReadingPosition,
  saveReadingPosition,
  type ReadingPosition,
} from "../features/conversation/historyNavigation.ts";
interface Context {
  selected: string;
  conversationId?: string | undefined;
  positionScope?: string;
  unread: Unread | undefined;
  messages: Message[];
  historyReady: boolean;
  output: LocalOutput[];
  settingsOpen: boolean;
  conversationListOpen: boolean;
  status: string;
  loadSequence: (sequence: number) => void;
  virtualTimeline: RefObject<VirtualTimelineHandle>;
  atBottom: RefObject<boolean>;
  historyElement: RefObject<HTMLElement>;
  hasAfter?: boolean;
  loadLatest?: () => void;
  historyLoading?: boolean;
}
export function useReadTracking({
  selected,
  conversationId,
  positionScope,
  unread,
  messages,
  historyReady,
  output,
  settingsOpen,
  conversationListOpen,
  status,
  loadSequence,
  virtualTimeline,
  atBottom,
  historyElement,
  hasAfter = false,
  loadLatest,
  historyLoading = false,
}: Context) {
  const [unreadBoundary, setUnreadBoundary] = useState<number | null>(null);
  const enteredView = useRef<string | null>(null);
  const positions = useRef(new Map<string, ReadingPosition>());
  const reloading = useRef<boolean>();
  if (reloading.current === undefined)
    reloading.current =
      !!positionScope &&
      performance
        .getEntriesByType("navigation")
        .some((entry) => "type" in entry && entry.type === "reload");
  const identity = conversationId ?? selected;
  const pendingJump = useRef<{
    identity: string;
    sequence: number;
    previous: Message[];
  } | null>(null);
  const pendingBottom = useRef<string | null>(null);
  const unreadJumps = useRef(new UnreadJumpTargets());
  const [navigation, setNavigation] = useState({
    identity,
    bottom: false,
    unread: false,
  });
  const updateNavigation = useEvent(() => {
    const viewport = historyElement.current;
    if (!viewport || !historyReady) return;
    // Keep Safari's elastic positions within the actual scrollable range.
    const maximum = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const top = Math.min(maximum, Math.max(0, viewport.scrollTop));
    const distance = maximum - top;
    const away = hasAfter || !atBottom.current;
    const sequence = virtualTimeline.current?.position()?.sequence;
    const unreadTarget = unreadJumps.current.target(
      identity,
      unread?.first,
      unread?.count ?? 0,
    );
    const unreadOffset =
      unreadTarget === undefined
        ? undefined
        : virtualTimeline.current?.offsetForSequence?.(unreadTarget);
    // A measurement correction can leave a sliver of the preceding row at the
    // top. The unread target is already in view and needs no jump shortcut.
    const unreadVisible =
      unreadOffset !== undefined &&
      unreadOffset >= 0 &&
      unreadOffset < viewport.clientHeight;
    setNavigation((previous) => {
      const bottom =
        away &&
        bottomShortcut(
          distance,
          viewport.clientHeight,
          hasAfter,
          previous.identity === identity && previous.bottom,
        );
      const unreadAhead =
        away &&
        unreadTarget !== undefined &&
        !unreadVisible &&
        (sequence === undefined || sequence < unreadTarget);
      return previous.identity === identity &&
        previous.bottom === bottom &&
        previous.unread === unreadAhead
        ? previous
        : { identity, bottom, unread: unreadAhead };
    });
  });
  useLayoutEffect(() => {
    virtualTimeline.current?.cancelScroll?.();
    pendingJump.current = null;
    pendingBottom.current = null;
  }, [identity, virtualTimeline]);
  const restoreAttempt = useRef<{
    identity: string;
    sequence: number;
    previous: Message[];
  } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  const savePosition = useEvent(() => {
    clearTimeout(saveTimer.current);
    if (!positionScope || !conversationId || enteredView.current !== identity)
      return;
    const position = positions.current.get(identity);
    if (position) saveReadingPosition(positionScope, identity, position);
  });
  const rememberPosition = useEvent(() => {
    if (enteredView.current !== identity) return;
    const position = virtualTimeline.current?.position();
    const sequence = position?.sequence;
    positions.current.delete(identity);
    positions.current.set(identity, {
      bottom: atBottom.current === true && !hasAfter,
      ...(sequence === undefined ? {} : { sequence }),
      offset: position?.offset ?? 0,
      through: messages.at(-1)?.sequence ?? 0,
    });
    if (positions.current.size > 32) {
      const oldest = positions.current.keys().next().value;
      if (oldest !== undefined) positions.current.delete(oldest);
    }
    if (positionScope && conversationId) {
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(savePosition, 250);
    }
  });
  const saveOnExit = useEvent(() => {
    rememberPosition();
    savePosition();
  });
  useLayoutEffect(() => {
    if (!positionScope) return;
    const mode = window.history.scrollRestoration;
    // The browser's previous raw pixel offset is unreliable in a newly
    // measured virtual list. Restore the saved message and offset instead.
    window.history.scrollRestoration = "manual";
    window.addEventListener("pagehide", saveOnExit);
    return () => {
      clearTimeout(saveTimer.current);
      window.removeEventListener("pagehide", saveOnExit);
      window.history.scrollRestoration = mode;
    };
  }, [positionScope, saveOnExit]);
  const readSent = useRef(new Map<string, number>());
  const readBusy = useRef(false);
  const readQueued = useRef(false);
  const mounted = useRef(true);
  const readTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  function scrollToBottom() {
    const timeline = virtualTimeline.current;
    if (timeline?.scrollToBottom) {
      timeline.scrollToBottom();
      return;
    }
    const viewport = historyElement.current;
    if (viewport)
      viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight;
  }
  const restoreHistory = useEvent(() => {
    const jump = pendingJump.current;
    if (
      jump?.identity === identity &&
      historyReady &&
      !historyLoading &&
      messages !== jump.previous
    ) {
      pendingJump.current = null;
      atBottom.current = false;
      const nearest = retainedJumpSequence(
        messages.map((message) => message.sequence),
        jump.sequence,
      );
      if (nearest !== undefined) {
        setUnreadBoundary(nearest);
        virtualTimeline.current?.scrollToSequence(nearest, 0, true);
      }
    }
    if (pendingBottom.current === identity && historyReady && !hasAfter) {
      pendingBottom.current = null;
      virtualTimeline.current?.scrollToBottom?.(true);
    }
    if (enteredView.current !== identity && (!unread || historyReady)) {
      const saved = positions.current.get(identity);
      const reloaded =
        !saved && reloading.current && positionScope && conversationId
          ? readReadingPosition(positionScope, identity)
          : undefined;
      const candidate = saved ?? reloaded;
      let position = candidate;
      if (
        candidate?.sequence !== undefined &&
        unread &&
        (candidate.sequence < unread.oldest ||
          candidate.sequence > unread.through)
      ) {
        positions.current.delete(identity);
        position = undefined;
      }
      const followBottom =
        position?.bottom === true &&
        (!reloaded || !unread || unread.through <= reloaded.through);
      if (position && !followBottom && position.sequence !== undefined) {
        let sequence = position.sequence;
        if (!messages.some((message) => message.sequence === sequence)) {
          const attempt = restoreAttempt.current;
          const covers =
            messages.length > 0 &&
            (messages[0]?.sequence ?? Infinity) <= sequence &&
            (messages.at(-1)?.sequence ?? -Infinity) >= sequence;
          if (!covers) {
            if (
              attempt?.identity !== identity ||
              attempt.sequence !== sequence
            ) {
              restoreAttempt.current = {
                identity,
                sequence,
                previous: messages,
              };
              loadSequence(sequence);
              return;
            }
            // Loading an around page leaves the previous tail visible. Do not
            // restore against that tail while the requested window is pending.
            if (historyLoading || attempt.previous === messages) return;
          }
          // A retracted anchor must not cause an endless around-page loop.
          const nearest =
            messages.find((message) => message.sequence >= sequence) ??
            messages.at(-1);
          if (nearest) sequence = nearest.sequence;
          else positions.current.delete(identity);
        }
        if (messages.length) {
          restoreAttempt.current = null;
          reloading.current = false;
          enteredView.current = identity;
          atBottom.current = false;
          virtualTimeline.current?.scrollToSequence(sequence, position.offset);
          setUnreadBoundary(unread?.first ?? null);
          updateNavigation();
          return;
        }
      }
      restoreAttempt.current = null;
      enteredView.current = identity;
      const first = followBottom ? undefined : unread?.first;
      if (first && !messages.some((message) => message.sequence === first)) {
        loadSequence(first);
        enteredView.current = null;
        return;
      }
      setUnreadBoundary(first || null);
      if (conversationId && historyReady) reloading.current = false;
      if (first) {
        virtualTimeline.current?.scrollToSequence(first);
        atBottom.current = false;
      } else {
        scrollToBottom();
        atBottom.current = true;
      }
    } else if (enteredView.current === identity && atBottom.current) {
      scrollToBottom();
    }
    rememberPosition();
    updateNavigation();
  });
  useLayoutEffect(() => {
    restoreHistory();
  }, [
    restoreHistory,
    messages,
    selected,
    identity,
    historyReady,
    output,
    unread,
    hasAfter,
    historyLoading,
  ]);
  const acknowledgeVisible = useEvent(() => {
    if (readTimer.current !== undefined) return;
    readTimer.current = setTimeout(() => {
      readTimer.current = undefined;
      recordVisibleRead().catch((error: unknown) => {
        console.error("Read tracking failed", error);
      });
    }, 250);
  });
  const recordVisibleRead = useEvent(async () => {
    if (
      !historyReady ||
      document.hidden ||
      !document.hasFocus() ||
      settingsOpen ||
      conversationListOpen
    )
      return;
    if (readBusy.current) {
      readQueued.current = true;
      return;
    }
    const viewport = historyElement.current;
    if (!viewport) return;
    const elements = [
      ...viewport.querySelectorAll<HTMLElement>("[data-sequence]"),
    ].map((element) => {
      const rect = element.getBoundingClientRect();
      return {
        sequence: Number(element.dataset.sequence),
        top: rect.top,
        bottom: rect.bottom,
      };
    });
    const through = visibleReadPosition(
      elements,
      viewport.getBoundingClientRect(),
      messages.some((message) => message.sequence === unread?.first)
        ? null
        : (unread?.first ?? null),
    );
    if (!through || (readSent.current.get(identity) || 0) >= through) return;
    const view = selected;
    const readIdentity = identity;
    readBusy.current = true;
    try {
      const acknowledged = await api.read(view, through).then(
        () => true,
        () => false,
      );
      if (!acknowledged) return; // Retry on the next snapshot, focus, or scroll.
      readSent.current.delete(readIdentity);
      readSent.current.set(readIdentity, through);
      if (readSent.current.size > 32) {
        const oldest = readSent.current.keys().next().value;
        if (oldest !== undefined) readSent.current.delete(oldest);
      }
    } finally {
      readBusy.current = false;
      if (readQueued.current && mounted.current) {
        readQueued.current = false;
        acknowledgeVisible();
      }
    }
  });
  useEffect(() => {
    acknowledgeVisible();
  }, [
    selected,
    messages,
    unread,
    historyReady,
    conversationListOpen,
    settingsOpen,
    status,
    acknowledgeVisible,
  ]);
  useEffect(() => {
    window.addEventListener("focus", acknowledgeVisible);
    document.addEventListener("visibilitychange", acknowledgeVisible);
    return () => {
      window.removeEventListener("focus", acknowledgeVisible);
      document.removeEventListener("visibilitychange", acknowledgeVisible);
    };
  }, [acknowledgeVisible]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      readQueued.current = false;
      clearTimeout(readTimer.current);
    };
  }, []);
  function jumpToUnread() {
    const target = unreadJumps.current.consume(identity);
    if (target === undefined) return;
    const first = Math.max(target, unread?.oldest ?? target);
    pendingBottom.current = null;
    atBottom.current = false;
    updateNavigation();
    const covers =
      (messages[0]?.sequence ?? Infinity) <= first &&
      (messages.at(-1)?.sequence ?? -Infinity) >= first;
    if (!historyReady || !covers) {
      pendingJump.current = { identity, sequence: first, previous: messages };
      loadSequence(first);
      return;
    }
    const nearest = retainedJumpSequence(
      messages.map((message) => message.sequence),
      first,
    );
    if (nearest === undefined) return;
    setUnreadBoundary(nearest);
    atBottom.current = false;
    virtualTimeline.current?.scrollToSequence(nearest, 0, true);
    requestAnimationFrame(acknowledgeVisible);
  }

  return {
    unreadBoundary,
    acknowledgeVisible,
    rememberPosition,
    jumpToUnread,
    updateNavigation,
    showJumpToBottom: navigation.identity === identity && navigation.bottom,
    showJumpToUnread: navigation.identity === identity && navigation.unread,
    jumpToBottom: () => {
      pendingJump.current = null;
      if (hasAfter || !historyReady) {
        pendingBottom.current = identity;
        loadLatest?.();
      } else {
        virtualTimeline.current?.scrollToBottom?.(true);
      }
    },
    resetEntry: () => {
      enteredView.current = null;
      positions.current.delete(identity);
    },
  };
}
