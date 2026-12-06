import type { Ledger } from "../features/conversation/console.ts";
import {
  clientMetricClock,
  recordClientDuration,
  recordClientMetric,
} from "../api/clientMetrics.ts";
import { metric } from "../api/clientMetricSchema.ts";
import type { RefObject } from "preact";
import type { VirtualTimelineHandle } from "./useVirtualTimeline.ts";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import type {
  History,
  HistoryRange,
  Message,
  Snapshot,
} from "../api/protocol.ts";
import { errorMessage } from "../api/protocol.ts";
import { api, ApiError } from "../api/client.ts";
import { NetworkError } from "../api/networkError.ts";
import {
  readOfflineHistory,
  saveOfflineHistory,
} from "../api/offlineAccount.ts";
import { serverBaseUrl } from "../api/server.ts";
import { HistoryLookahead } from "../features/conversation/historyLookahead.ts";
import { ingest } from "../features/conversation/console.ts";
import {
  mergePage,
  previewPage,
  HistoryCache,
} from "../features/conversation/historyCache.ts";
import type { CachedHistory } from "../features/conversation/historyCache.ts";
import { useEvent } from "./useEvent.ts";
import type { ValueRef } from "./refs.ts";

export function useHistory(
  state: Snapshot,
  selected: string,
  tail: Message[],
  currentState: ValueRef<Snapshot>,
  ledger: ValueRef<Ledger>,
  virtualTimeline: RefObject<VirtualTimelineHandle>,
  atBottom: RefObject<boolean>,
  nameColors = false,
  offline = false,
) {
  const cache = useRef(new HistoryCache());
  const lookahead = useRef(new HistoryLookahead());
  const [loaded, setLoaded] = useState<CachedHistory | null>(null);
  const [historyError, setHistoryError] = useState("");
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [jump, setJump] = useState<
    { view: string; sequence: number } | undefined
  >();
  const target = jump?.view === selected ? jump.sequence : undefined;
  const active = useRef(selected);
  useLayoutEffect(() => {
    active.current = selected;
  }, [selected]);
  const current = useRef(loaded);
  const timing = useRef<{
    page: CachedHistory;
    outcome: typeof metric.historyFetched | typeof metric.historyReused;
    started: number;
  }>();
  const request = useRef<AbortController | null>(null);
  const paused = useRef(false);
  const lastRange = useRef<{
    range: HistoryRange;
    direction?: "older" | "newer";
  }>({ range: {} });
  const unread = state.unread[selected];
  const account = state.account_access?.id;
  const offlineWrites = useRef(
    new Map<string, { page: CachedHistory; policy: number }>(),
  );
  const offlineWriteTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    const queue = offlineWrites.current;
    return () => {
      clearTimeout(offlineWriteTimer.current);
      offlineWriteTimer.current = undefined;
      queue.clear();
    };
  }, [account, offline]);
  const roomIds = useMemo(
    () => new Map(state.rooms.map((room) => [room.name, room.id])),
    [state.rooms],
  );
  const id = state.private_access[selected]?.id ?? roomIds.get(selected);
  const completeTail = useMemo<CachedHistory | null>(() => {
    if (!unread || !id) return null;
    const complete =
      tail.length === 0
        ? unread.through === 0
        : tail[0]?.sequence === unread.oldest &&
          tail.at(-1)?.sequence === unread.through;
    return complete || offline
      ? {
          view: selected,
          id,
          messages: tail,
          revision: unread.revision,
          through: unread.through,
          oldest: unread.oldest,
          has_before:
            !complete && !!tail.length && tail[0]?.sequence !== unread.oldest,
          has_after: false,
        }
      : null;
  }, [selected, id, tail, unread, offline]);
  const cached = cache.current.get(selected);
  const candidate =
    loaded?.view === selected && loaded.id === id
      ? loaded
      : cached && cached.id === id && unread
        ? cached
        : completeTail;
  const visible = useMemo(
    () => (candidate && unread ? previewPage(candidate, unread, tail) : null),
    [candidate, unread, tail],
  );
  const historyReady = !!unread && visible !== null;
  // Derive ordering without mutating the committed ledger during render.
  const renderLedger = useMemo(
    () =>
      ingest(
        { rooms: state.rooms, direct: state.direct },
        {
          sequence: ledger.current.sequence,
          messages: new Map(ledger.current.messages),
        },
        visible?.messages ?? [],
      ),
    [state.rooms, state.direct, visible?.messages, ledger],
  );
  useLayoutEffect(() => {
    ledger.current = renderLedger;
    const observed = timing.current;
    if (observed && observed.page === loaded && loaded.view === selected) {
      timing.current = undefined;
      recordClientDuration(observed.outcome, observed.started);
    }
  }, [renderLedger, ledger, loaded, selected]);
  function commit(
    page: CachedHistory,
    started?: number,
    outcome:
      | typeof metric.historyFetched
      | typeof metric.historyReused = metric.historyFetched,
  ) {
    const metadata = currentState.current.unread[page.view];
    if (metadata)
      page = { ...page, through: metadata.through, oldest: metadata.oldest };
    cache.current.store(page);
    current.current = page;
    timing.current =
      started === undefined ? undefined : { page, outcome, started };
    setLoaded(page);
    ingest(currentState.current, ledger.current, page.messages);
    if (!offline && account && metadata?.revision === page.revision) {
      offlineWrites.current.set(page.id, {
        page,
        policy: currentState.current.policy_revision,
      });
      if (offlineWriteTimer.current === undefined) {
        const server = serverBaseUrl();
        offlineWriteTimer.current = setTimeout(() => {
          offlineWriteTimer.current = undefined;
          for (const { page, policy } of offlineWrites.current.values()) {
            saveOfflineHistory(server, page, policy).catch((error: unknown) =>
              console.error("Offline history save failed", error),
            );
          }
          offlineWrites.current.clear();
        }, 250);
      }
    }
  }
  function cancelRequest() {
    request.current?.abort();
    request.current = null;
    setLoading(false);
  }
  async function fetchPage(range: HistoryRange, direction?: "older" | "newer") {
    paused.current = false;
    lastRange.current =
      direction === undefined ? { range } : { range, direction };
    if (offline) {
      setHistoryError(new NetworkError().message);
      return;
    }
    const view = active.current;
    const snapshot = currentState.current;
    const conversationId =
      snapshot.private_access[view]?.id ??
      snapshot.rooms.find((room) => room.name === view)?.id;
    if (!conversationId || !snapshot.unread[view]) return;
    const historyStarted = clientMetricClock();
    cancelRequest();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setHistoryError("");
    const matchesSnapshot = (page: History) => {
      const latest = currentState.current;
      return (
        latest.unread[view]?.revision === page.revision &&
        (!page.message_display_names ||
          page.message_display_names.version === latest.display_name_version) &&
        (!nameColors ||
          !page.name_colors ||
          page.name_colors.version === latest.color_version)
      );
    };
    try {
      let page;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const started = performance.now();
          page = await api.history(view, controller.signal, range, nameColors);
          lookahead.current.sample(performance.now() - started);
          if (page.view !== view)
            throw new Error(
              "History response belongs to another conversation.",
            );
          if (matchesSnapshot(page)) break;
        } catch (error) {
          if (
            !(error instanceof ApiError && error.status === 409) ||
            attempt === 2
          )
            throw error;
        }
        if (controller.signal.aborted) return;
        if (attempt < 2)
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, 25 * 2 ** attempt);
            controller.signal.addEventListener("abort", finish, { once: true });
          });
        if (controller.signal.aborted) return;
      }
      if (!page || !matchesSnapshot(page)) {
        paused.current = true;
        throw new Error("History is changing quickly. Retry the current page.");
      }
      const latest = currentState.current;
      const latestId =
        latest.private_access[view]?.id ??
        latest.rooms.find((room) => room.name === view)?.id;
      if (
        controller.signal.aborted ||
        active.current !== view ||
        latestId !== conversationId
      )
        return;
      const previous = current.current;
      commit(
        direction &&
          previous?.view === view &&
          previous.id === conversationId &&
          previous.revision === page.revision
          ? mergePage(previous, page, direction)
          : {
              ...page,
              id: conversationId,
              through: latest.unread[view]?.through ?? 0,
              oldest: latest.unread[view]?.oldest ?? 0,
            },
        historyStarted,
      );
      // A jump applies to this fetch only. Later refreshes use the visible
      // window's anchor, and live appends can resume their merge path.
      if (range.around !== undefined)
        setJump((pending) =>
          pending?.view === view && pending.sequence === range.around
            ? undefined
            : pending,
        );
    } catch (error) {
      if (!controller.signal.aborted) {
        recordClientMetric(metric.historyFailed);
        if (error instanceof ApiError && error.status === 409)
          paused.current = true;
        if (
          error instanceof ApiError &&
          [401, 403, 404].includes(error.status)
        ) {
          cache.current.delete(view);
          current.current = null;
          setLoaded(null);
        }
        setHistoryError(errorMessage(error));
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }
  useEffect(() => {
    paused.current = false;
    lookahead.current.reset();
    setJump(undefined);
    setHistoryError("");
    cancelRequest();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [selected, id, state.policy_revision, nameColors, offline]);
  useEffect(() => {
    if (!offline || !id || !unread || !account) return;
    if (
      current.current?.id === id &&
      current.current.revision === unread.revision
    )
      return;
    let active = true;
    readOfflineHistory(
      serverBaseUrl(),
      account,
      selected,
      id,
      unread.revision,
      state.policy_revision,
    )
      .then((page) => {
        if (!active || !page) return;
        cache.current.store(page);
        current.current = page;
        setLoaded(page);
      })
      .catch((error: unknown) => setHistoryError(errorMessage(error)));
    return () => {
      active = false;
    };
  }, [offline, id, selected, unread, account, state.policy_revision]);
  const tailIds = useMemo(
    () => new Set(tail.map((message) => message.id)),
    [tail],
  );
  function projectionsReady(page: CachedHistory): boolean {
    const namesReady =
      state.display_name_version === undefined ||
      page.message_display_names?.version === state.display_name_version;
    const paletteReady =
      !nameColors ||
      state.color_version === undefined ||
      page.name_colors?.version === state.color_version;
    return (
      (namesReady && paletteReady) ||
      page.messages.every((message) => tailIds.has(message.id))
    );
  }
  useEffect(() => {
    // Revocation and resource identity reuse cannot retain accessible cached history.
    for (const [view, page] of cache.current) {
      const accessId = state.private_access[view]?.id ?? roomIds.get(view);
      if (!accessId || accessId !== page.id) cache.current.delete(view);
    }
  }, [roomIds, state.private_access]);
  const synchronize = useEvent(() => {
    if (offline) {
      if (target !== undefined) {
        setJump(undefined);
        setHistoryError(new NetworkError().message);
      }
      return;
    }
    if (request.current || paused.current) return;
    const historyStarted = clientMetricClock();
    setHistoryError("");
    if (!unread || !id) {
      setLoaded(null);
      setLoading(false);
      return;
    }
    if (
      target === undefined &&
      visible?.id === id &&
      visible.revision === unread.revision &&
      projectionsReady(visible)
    ) {
      if (current.current !== visible) {
        const changedWindow =
          current.current?.view !== selected ||
          current.current.id !== visible.id;
        commit(
          visible,
          changedWindow ? historyStarted : undefined,
          metric.historyReused,
        );
      }
      return;
    }
    const previous =
      current.current?.view === selected && current.current.id === id
        ? current.current
        : candidate;
    if (
      target === undefined &&
      previous?.view === selected &&
      previous.id === id &&
      previous.oldest === unread.oldest &&
      projectionsReady(previous)
    ) {
      const last = previous.through;
      const additions = tail.filter((message) => message.sequence > last);
      if (
        additions.length &&
        previous.revision + additions.length === unread.revision
      ) {
        if (previous.has_after) {
          commit({ ...previous, revision: unread.revision });
          return;
        }
        const merged = mergePage(
          previous,
          {
            view: selected,
            messages: tail,
            revision: unread.revision,
            has_before: previous.has_before,
            has_after: false,
          },
          "newer",
        );
        commit(merged);
        return;
      }
    }
    // Refresh only the current window after edits/reactions/cleanup; do not download earlier history.
    const anchor =
      target ??
      (previous?.view === selected && !atBottom.current
        ? virtualTimeline.current?.anchor()
        : undefined);
    fetchPage(anchor === undefined ? {} : { around: anchor }).catch(
      (error: unknown) => setHistoryError(errorMessage(error)),
    );
  });
  useEffect(() => {
    synchronize();
  }, [
    synchronize,
    offline,
    selected,
    id,
    unread?.revision,
    unread?.oldest,
    unread?.through,
    tail,
    state.policy_revision,
    state.color_version,
    state.display_name_version,
    nameColors,
    retry,
    target,
  ]);
  const messages = useMemo(
    () =>
      visible !== null
        ? visible.has_after
          ? visible.messages
          : [
              ...visible.messages,
              ...tail.filter(
                (message) =>
                  message.sequence > (visible.messages.at(-1)?.sequence ?? 0),
              ),
            ].slice(-1000)
        : tail,
    [visible, tail],
  );
  return {
    unread,
    renderLedger,
    lookahead: lookahead.current,
    historyReady,
    messages,
    nameColors: visible?.name_colors,
    messageDisplayNames: visible?.message_display_names,
    historyError,
    loading,
    refreshing: loading && target === undefined && visible !== null,
    hasBefore: visible?.has_before ?? false,
    hasAfter: visible?.has_after ?? false,
    retryHistory: () => {
      const { range, direction } = lastRange.current;
      fetchPage(range, direction).catch((error: unknown) =>
        setHistoryError(errorMessage(error)),
      );
    },
    loadOlder: () => {
      const first = visible?.messages[0];
      if (!request.current && first && visible?.has_before)
        fetchPage({ before: first.sequence }, "older").catch((error: unknown) =>
          setHistoryError(errorMessage(error)),
        );
    },
    loadNewer: () => {
      const last = visible?.messages.at(-1);
      if (!request.current && last && visible?.has_after)
        fetchPage({ after: last.sequence }, "newer").catch((error: unknown) =>
          setHistoryError(errorMessage(error)),
        );
    },
    loadLatest: () => {
      setJump(undefined);
      if (
        completeTail &&
        active.current === selected &&
        currentState.current === state
      ) {
        paused.current = false;
        lastRange.current = { range: {} };
        cancelRequest();
        setHistoryError("");
        commit(completeTail);
        return;
      }
      // Start the fetch immediately. A queued synchronization effect can still
      // see the old window and restore it if we only invalidate the cache.
      fetchPage({}).catch((error: unknown) =>
        setHistoryError(errorMessage(error)),
      );
    },
    loadSequence: (sequence: number) => {
      paused.current = false;
      cancelRequest();
      setJump({ view: active.current, sequence });
      setRetry((value) => value + 1);
    },
  };
}
