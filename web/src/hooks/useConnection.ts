import {
  recordClientMetric,
  clientMetricClock,
  recordClientDuration,
} from "../api/clientMetrics.ts";
import { metric } from "../api/clientMetricSchema.ts";
import { sameMediaAuthority } from "../features/conversation/mediaAuthority.ts";
import { mediaConfigCache } from "../api/mediaConfigCache.ts";
import { invalidateMedia } from "../features/conversation/mediaInvalidation.ts";
import { serverBaseUrl } from "../api/server.ts";
import {
  clearOfflineAccount,
  offlineAccountDeadline,
  offlineWriteSession,
  saveOfflineSnapshot,
} from "../api/offlineAccount.ts";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  Snapshot,
  Acknowledgement,
  BotActivity,
  ChatNotification,
} from "../api/protocol.ts";
import { applyAvatar } from "../features/preferences/avatar.ts";
import { parseFrame } from "../api/protocol.ts";
import { api, ApiError, isUnauthorized } from "../api/client.ts";
import {
  boundSnapshot,
  applyConversation,
} from "../features/conversation/historyCache.ts";
import { SocketTails } from "../features/conversation/socketTails.ts";
import { snapshotSync, olderSnapshot } from "./sync.ts";

export type ConnectionStatus =
  "connecting" | "online" | "offline" | "reconnecting";

interface Callbacks {
  onNotification?: (notification: ChatNotification) => void;
  onSnapshot: (previous: Snapshot, data: Snapshot, baseline: boolean) => void;
  onResult: (data: Acknowledgement) => void;
  onDisconnect: () => void;
  onLogout: (reason?: "remote" | "expired") => void;
  whenIdle?: (callback: () => void) => () => void;
}
export function useConnection(
  initial: Snapshot,
  handlers: Callbacks,
  nameColors = false,
  cached = false,
) {
  const [state, setState] = useState(initial);
  const [botCommandVersions, setBotCommandVersions] = useState(
    new Map<string, number>(),
  );
  const [botCommandsAvailable, setBotCommandsAvailable] = useState(false);
  const [botCommandsGeneration, setBotCommandsGeneration] = useState(0);
  const [botActivities, setBotActivities] = useState<BotActivity[]>([]);
  const currentState = useRef(initial);
  const [status, setStatus] = useState<ConnectionStatus>(
    cached || navigator.onLine === false ? "offline" : "connecting",
  );
  const disconnected = status === "offline" || status === "reconnecting";
  const socket = useRef<WebSocket | null>(null);
  const readySocket = useRef<WebSocket | null>(null);
  const callbacks = useRef(handlers);
  callbacks.current = handlers;
  const projection = useRef(nameColors);
  const cachedStartup = useRef(cached);
  const changeProjection = useRef<(enabled: boolean) => void>(() => {});
  useEffect(() => {
    const startup = clientMetricClock();
    let disconnectedAt: number | undefined;
    let stopped = false;
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let awaitingBaseline = true;
    let attempts = 0;
    let everReady = false;
    let checkCachedSession = cachedStartup.current;
    const base = serverBaseUrl();
    let checkpoint = currentState.current.resume
      ? currentState.current
      : undefined;
    const reportApplicationError = (error: unknown) => {
      console.error("Snapshot application failed", error);
    };
    const handleSyncError = (error: unknown) => {
      if (!stopped && isUnauthorized(error)) {
        stopped = true;
        clearTimeout(retry);
        clearTimeout(resumeTimer);
        clearTimeout(saveTimer);
        socket.current?.close();
        clearOfflineAccount(base, currentState.current.account_access.id).catch(
          reportApplicationError,
        );
        if (!disposed)
          callbacks.current.onLogout(
            error.code === "session_revoked" ? "remote" : "expired",
          );
      }
      // Transient refresh failures retry on reconnect/focus; socket updates remain authoritative.
    };
    const refreshMedia = (ids?: string[]) => {
      invalidateMedia(ids, true).catch((error: unknown) =>
        console.error("Media invalidation failed", error),
      );
    };
    const evictChangedRoomAvatars = (data: Snapshot) => {
      const previous = currentState.current.rooms;
      if (previous === data.rooms || !previous.some((room) => room.avatar))
        return;
      const current = new Map(data.rooms.map((room) => [room.id, room.avatar]));
      const replaced = previous.flatMap((room) => {
        if (!room.avatar || current.get(room.id) === room.avatar) return [];
        const id = /\/avatars\/([a-f0-9-]+)\/file$/u.exec(room.avatar)?.[1];
        return id ? [id] : [];
      });
      if (replaced.length) refreshMedia(replaced);
    };
    const createSync = () =>
      snapshotSync<Snapshot>(
        () => api.me(projection.current),
        (data, baseline, source) => {
          if (
            currentState.current.account_access.id !== data.account_access.id
          ) {
            handleSyncError(
              new ApiError(401, "The signed-in account changed."),
            );
            return;
          }
          if (source === "http") {
            clearTimeout(saveTimer);
            saveTimer = undefined;
            checkpoint = data.resume ? data : undefined;
            evictChangedRoomAvatars(data);
          }
          const previous = currentState.current;
          currentState.current = data;
          setState(data);
          if (
            source === "socket" &&
            saveTimer === undefined &&
            offlineWriteSession(base) &&
            (data.rooms !== previous.rooms ||
              data.direct !== previous.direct ||
              data.unread !== previous.unread ||
              data.preferences !== previous.preferences ||
              data.policy_revision !== previous.policy_revision)
          )
            saveTimer = setTimeout(() => {
              saveTimer = undefined;
              saveOfflineSnapshot(base, currentState.current).catch(
                reportApplicationError,
              );
            }, 500);
          callbacks.current.onSnapshot(previous, data, baseline);
        },
        handleSyncError,
        olderSnapshot,
      );
    let sync = createSync();
    changeProjection.current = (enabled) => {
      if (stopped || projection.current === enabled) return;
      projection.current = enabled;
      checkpoint = undefined;
      // All acknowledgements have arrived. Replace the projection without
      // reporting a transport failure or accepting an old HTTP refresh.
      const previous = socket.current;
      socket.current = null;
      readySocket.current = null;
      previous?.close();
      clearTimeout(retry);
      connect();
    };
    const resume = () => {
      if (document.hidden) disconnectedAt = undefined;
      clearTimeout(resumeTimer);
      if (stopped || document.hidden) return;
      if (!socket.current || socket.current.readyState === WebSocket.CLOSED) {
        clearTimeout(retry);
        connect();
      } else if (
        socket.current?.readyState === WebSocket.OPEN &&
        !awaitingBaseline
      ) {
        // Browsers emit focus/visibility/pageshow together. Let that burst settle;
        // an opening/reconnecting socket already supplies a complete baseline.
        resumeTimer = setTimeout(() => {
          if (
            !stopped &&
            !document.hidden &&
            !awaitingBaseline &&
            socket.current?.readyState === WebSocket.OPEN
          )
            sync.refresh().catch(reportApplicationError);
        }, 100);
      }
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    const offline = () => {
      clearTimeout(retry);
      clearTimeout(resumeTimer);
      readySocket.current = null;
      setStatus("offline");
      socket.current?.close();
    };
    window.addEventListener("offline", offline);
    function connect() {
      if (stopped) return;
      if (navigator.onLine === false) {
        setStatus("offline");
        return;
      }
      clearTimeout(resumeTimer);
      sync.stop();
      sync = createSync();
      awaitingBaseline = true;
      setStatus((previous) =>
        previous === "connecting" ? previous : "reconnecting",
      );
      const url = new URL("ws", serverBaseUrl());
      if (projection.current) url.searchParams.set("colors", "1");
      const offered = checkpoint?.resume;
      let tails = new SocketTails(checkpoint);
      url.searchParams.set("delta", "1");
      if (offered) url.searchParams.set("resume", offered);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const opening = clientMetricClock();
      const ws = new WebSocket(url);
      let opened: number | undefined;
      if (opening !== undefined) {
        ws.onopen = () => {
          if (stopped || socket.current !== ws) return;
          recordClientDuration(metric.chatHandshake, opening);
          opened = clientMetricClock();
        };
      }
      const markReady = () => {
        recordClientDuration(metric.chatSync, opened);
        if (!everReady) recordClientDuration(metric.chatStartup, startup);
        else if (!document.hidden)
          recordClientDuration(metric.chatReconnect, disconnectedAt);
        disconnectedAt = undefined;
        if (checkCachedSession) {
          checkCachedSession = false;
          sync.refresh().catch(reportApplicationError);
        }
      };
      socket.current = ws;
      const reconnecting = everReady;
      let baseline = true;
      ws.onmessage = (event) => {
        if (stopped || socket.current !== ws) return;
        const data = parseFrame(String(event.data));
        if (!data) {
          recordClientMetric(metric.socketInvalid);
          return;
        }
        if (data.kind === "notification") {
          if (!awaitingBaseline) callbacks.current.onNotification?.(data);
          return;
        }
        if (data.kind === "resumed") {
          if (!awaitingBaseline || !offered) return;
          awaitingBaseline = false;
          baseline = false;
          readySocket.current = ws;
          setStatus("online");
          const hasBotCommands = data.bot_commands === true;
          setBotCommandsAvailable(hasBotCommands);
          if (reconnecting) {
            recordClientMetric(metric.socketResumed);
            if (hasBotCommands) setBotCommandsGeneration((value) => value + 1);
          }
          markReady();
          everReady = true;
          attempts = 0;
          if (reconnecting) refreshMedia();
          return;
        }
        if (data.kind === "media") {
          refreshMedia(data.ids);
          return;
        }
        if (data.kind === "activity") {
          setBotActivities((items) => {
            const live = items.filter(
              (item) => item.expires > Date.now() / 1000,
            );
            const index = live.findIndex(
              (item) =>
                item.account_id === data.account_id &&
                item.conversation_id === data.conversation_id,
            );
            if (data.state === "idle")
              return index === -1
                ? live
                : live.filter((_, position) => position !== index);
            // Replace in place so a streaming bot keeps its row while others work.
            if (index === -1) return [...live, data].slice(-128);
            return live.map((item, position) =>
              position === index ? data : item,
            );
          });
          return;
        }
        if (data.kind === "bot_commands") {
          if (data.empty) {
            setBotCommandsAvailable(false);
            return;
          }
          setBotCommandsAvailable(true);
          setBotCommandVersions((previous) =>
            new Map(previous).set(
              data.conversation_id,
              (previous.get(data.conversation_id) ?? 0) + 1,
            ),
          );
          return;
        }
        if (data.kind === "snapshot") {
          checkpoint = data.resume ? data : undefined;
          tails = new SocketTails(data);
          mediaConfigCache.observeInstance(
            serverBaseUrl(),
            data.sync?.instance,
          );
          if (
            (awaitingBaseline && reconnecting) ||
            !sameMediaAuthority(currentState.current, data)
          )
            refreshMedia();
          else evictChangedRoomAvatars(data);
          const firstSnapshot = awaitingBaseline;
          awaitingBaseline = false;
          attempts = 0;
          readySocket.current = ws;
          setStatus("online");
          const hasBotCommands = data.bot_commands === true;
          setBotCommandsAvailable(hasBotCommands);
          if (firstSnapshot && reconnecting && hasBotCommands)
            setBotCommandsGeneration((value) => value + 1);
          clearTimeout(resumeTimer);
          const ids = new Set([
            ...data.rooms.map((room) => room.id),
            ...Object.values(data.private_access).map((access) => access.id),
          ]);
          setBotCommandVersions(
            (previous) => new Map([...previous].filter(([id]) => ids.has(id))),
          );
          setBotActivities((items) =>
            items.filter((item) => ids.has(item.conversation_id)),
          );
          sync.receive(boundSnapshot(data), baseline);
          if (firstSnapshot) {
            if (reconnecting) recordClientMetric(metric.socketResynced);
            markReady();
          }
          everReady = true;
          baseline = false;
        } else if (
          data.kind === "conversation" ||
          data.kind === "conversation_delta"
        ) {
          const update = tails.apply(data);
          if (!update) {
            checkpoint = undefined;
            readySocket.current = null;
            ws.close();
            return;
          }
          const previous = currentState.current;
          if (
            (previous.unread[update.view]?.revision ?? 0) >
            update.unread.revision
          )
            return;
          const next = applyConversation(previous, update);
          if (!next) {
            sync.refresh().catch(reportApplicationError);
            return;
          }
          sync.receive(next, awaitingBaseline);
        } else if (data.kind === "avatar") {
          const old = currentState.current.avatars?.[data.username];
          const id = old
            ? /\/avatars\/([a-f0-9-]+)\/file/u.exec(old)?.[1]
            : undefined;
          if (id) refreshMedia([id]);
          sync.receive(applyAvatar(currentState.current, data), true);
        } else if (data.kind === "presence") {
          sync.receive({ ...currentState.current, online: data.online }, true);
        } else if (data.kind === "read") {
          sync.receive({ ...currentState.current, unread: data.unread }, true);
        } else if (data.kind === "notice" || data.kind === "error") {
          callbacks.current.onResult(data);
        }
      };
      ws.onclose = () => {
        if (stopped || socket.current !== ws) return;
        clearTimeout(resumeTimer);
        if (awaitingBaseline) recordClientMetric(metric.socketFailed);
        else if (!document.hidden)
          recordClientMetric(metric.socketDisconnected);
        readySocket.current = null;
        if (everReady && !document.hidden)
          disconnectedAt ??= clientMetricClock();
        setStatus("offline");

        setBotActivities([]);
        callbacks.current.onDisconnect();
        if (stopped || socket.current !== ws) return;
        // Authentication and the backoff run together; a slow health check must
        // not add another network round trip before the socket can reconnect.
        if (navigator.onLine !== false) {
          retry = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15000));
          api.session().catch((error: unknown) => {
            if (!stopped && socket.current === ws) handleSyncError(error);
          });
        }
      };
      ws.onerror = () => ws.close();
    }
    connect();
    return () => {
      disposed = true;
      stopped = true;
      sync.stop();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", offline);
      clearTimeout(retry);
      clearTimeout(resumeTimer);
      clearTimeout(saveTimer);
      readySocket.current = null;
      socket.current?.close();
    };
  }, []);
  useEffect(() => {
    if (!disconnected) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const server = serverBaseUrl();
    const check = () =>
      offlineAccountDeadline(server).then((expires) => {
        if (!active || expires === undefined) return;
        const remaining = expires - Date.now();
        if (remaining > 0) {
          timer = setTimeout(
            () => {
              check().catch(console.error);
            },
            Math.min(2_147_483_647, remaining),
          );
          return;
        }
        clearOfflineAccount(server).catch(console.error);
        callbacks.current.onLogout("expired");
      });
    check().catch(console.error);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [disconnected]);
  useEffect(() => {
    if (projection.current === nameColors) return;
    const change = () => changeProjection.current(nameColors);
    if (callbacks.current.whenIdle) return callbacks.current.whenIdle(change);
    // A caller without a drain barrier must fail outstanding work explicitly;
    // the deliberately detached old socket will not deliver its close callback.
    callbacks.current.onDisconnect();
    change();
    return undefined;
  }, [nameColors]);

  return {
    state,
    currentState,
    status,
    socket: readySocket,
    botCommandVersions,
    botCommandsAvailable,
    botCommandsGeneration,
    botActivities,
  };
}
