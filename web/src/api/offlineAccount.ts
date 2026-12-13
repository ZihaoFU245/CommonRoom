import { isSnapshot, parseFrame, type Snapshot } from "./protocol.ts";
import type { FileInfo } from "../features/conversation/mediaAccess.ts";
import {
  applyConversation,
  boundSnapshot,
  type CachedHistory,
} from "../features/conversation/historyCache.ts";
import { SocketTails } from "../features/conversation/socketTails.ts";
import {
  type BackgroundSyncOutcome,
  maxMetricCount,
} from "./clientMetricSchema.ts";

interface OfflineAccount {
  server: string;
  account: string;
  expires: number;
  generation: string;
  sessionId?: string | undefined;
  policy: number;
  instance?: string | undefined;
  revision: number;
  replay?: {
    cursor: string;
    colors: boolean;
    checked: number;
    inFlight?: number | undefined;
    needsForeground?: boolean;
    exact?: boolean;
  };
}

let opening: Promise<IDBDatabase> | undefined;
let current:
  | Pick<
      OfflineAccount,
      "server" | "account" | "expires" | "generation" | "sessionId"
    >
  | undefined;
let revision = 0;

export function offlineAccountRevision() {
  return revision;
}

function database() {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("commonroom-offline", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("accounts");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
    request.onerror = () =>
      reject(request.error ?? new Error("Offline storage could not open."));
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

function scope() {
  return new URL(".", document.baseURI).href;
}

async function access<T>(
  mode: IDBTransactionMode,
  update: (
    saved: OfflineAccount | undefined,
    store: IDBObjectStore,
    resource?: unknown,
  ) => T,
  appScope?: string,
  resource?: IDBValidKey,
) {
  if (!globalThis.isSecureContext || !globalThis.indexedDB) return undefined;
  try {
    const key = appScope ?? scope();
    const db = await database();
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction("accounts", mode);
      const store = transaction.objectStore("accounts");
      const request = store.get(key);
      let result: T;
      const record = resource === undefined ? undefined : store.get(resource);
      let handled = false;
      const ready = () => {
        if (
          handled ||
          request.readyState !== "done" ||
          record?.readyState === "pending"
        )
          return;
        handled = true;
        result = update(
          request.result as OfflineAccount | undefined,
          store,
          record?.result as unknown,
        );
      };
      request.onsuccess = ready;
      if (record) record.onsuccess = ready;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () =>
        reject(
          transaction.error ??
            new Error("Offline storage transaction aborted."),
        );
    });
  } catch {
    // Unavailable storage must not interrupt an online session.
    return undefined;
  }
}

function clearResources(store: IDBObjectStore, key: string) {
  store.delete(IDBKeyRange.bound([key], [key, []]));
}

const offlineSnapshotByteLimit = 8 * 1024 * 1024;
const offlineHistoryByteLimit = 16 * 1024 * 1024;
export const offlineMessageByteBudget =
  offlineSnapshotByteLimit + offlineHistoryByteLimit;

export async function offlineMessageBytes() {
  const key = scope();
  return access(
    "readonly",
    (_saved, store, snapshot) => {
      const bytes = snapshot ? JSON.stringify(snapshot).length * 2 : 0;
      return new Promise<number>((resolve) => {
        const request = store.get([key, "history-index"]);
        request.onsuccess = () => {
          const index = request.result as HistoryRecord[] | undefined;
          resolve(
            bytes +
              (index ?? []).reduce((total, entry) => total + entry.bytes, 0),
          );
        };
      });
    },
    key,
    [key, "snapshot"],
  );
}

export async function clearOfflineMessages() {
  const key = scope();
  revision++;
  current = undefined;
  return access("readwrite", (saved, store) => {
    store.delete([key, "snapshot"]);
    store.delete([key, "history-index"]);
    store.delete(IDBKeyRange.bound([key, "history"], [key, "history", []]));
    if (saved)
      store.put(
        {
          ...saved,
          generation: crypto.randomUUID(),
          revision: 0,
          replay: undefined,
        },
        key,
      );
    return true;
  });
}

export interface DeviceStorageSettings {
  cacheMiB: number;
}

const defaultDeviceStorage: DeviceStorageSettings = {
  cacheMiB: 256,
};

function deviceStorageKey(appScope: string) {
  return `device-storage:${appScope}`;
}

function readDeviceStorage(value: unknown): DeviceStorageSettings {
  if (!value || typeof value !== "object" || !("cacheMiB" in value))
    return defaultDeviceStorage;
  const { cacheMiB } = value;
  return typeof cacheMiB === "number" &&
    Number.isInteger(cacheMiB) &&
    cacheMiB >= 64 &&
    cacheMiB <= 2048
    ? { cacheMiB }
    : defaultDeviceStorage;
}

export async function deviceStorage(appScope: string) {
  return (
    (await access(
      "readonly",
      (_saved, _store, resource) => readDeviceStorage(resource),
      appScope,
      deviceStorageKey(appScope),
    )) ?? defaultDeviceStorage
  );
}

export function saveDeviceStorage(
  appScope: string,
  settings: DeviceStorageSettings,
) {
  return access(
    "readwrite",
    (_saved, store) => {
      store.put(settings, deviceStorageKey(appScope));
      return true;
    },
    appScope,
  );
}

type CacheEvent =
  | "shellHits"
  | "shellMisses"
  | "mediaHits"
  | "mediaMisses"
  | "mediaAuthRefreshes";

const noCacheActivity = {
  shellHits: 0,
  shellMisses: 0,
  mediaHits: 0,
  mediaMisses: 0,
  mediaAuthRefreshes: 0,
};

export function cacheActivity(appScope: string, event?: CacheEvent) {
  const key = `cache-activity:${appScope}`;
  return access(
    event ? "readwrite" : "readonly",
    (_saved, store, resource) => {
      const counts = (resource as typeof noCacheActivity | undefined) ?? {
        ...noCacheActivity,
      };
      if (event) {
        counts[event] = Math.min(Number.MAX_SAFE_INTEGER, counts[event] + 1);
        store.put(counts, key);
      }
      return counts;
    },
    appScope,
    key,
  );
}

export function appBuildPin(
  appScope: string,
  update: { client: string; build: string } | { liveClients: Set<string> },
) {
  const key = `app-build-pins:${appScope}`;
  return access(
    "readwrite",
    (_saved, store, resource) => {
      let pins = (resource as [string, string][] | undefined) ?? [];
      if ("liveClients" in update) {
        pins = pins.filter(([client]) => update.liveClients.has(client));
      } else {
        pins = pins.filter(([client]) => client !== update.client);
        pins.push([update.client, update.build]);
        if (pins.length > 256) pins.shift();
      }
      store.put(pins, key);
      return new Set(pins.map(([, build]) => build));
    },
    appScope,
    key,
  );
}

type PushCounts = { accepted: number; failed: number };

export async function savePushOutcome(
  appScope: string,
  sessionId: string,
  outcome: keyof PushCounts,
) {
  const key = [appScope, "push-metrics"];
  await access(
    "readwrite",
    (saved, store, resource) => {
      if (saved?.sessionId !== sessionId || saved.expires <= Date.now()) return;
      const counts = (resource as PushCounts | undefined) ?? {
        accepted: 0,
        failed: 0,
      };
      if (counts.accepted + counts.failed >= maxMetricCount) return;
      counts[outcome]++;
      store.put(counts, key);
    },
    appScope,
    key,
  );
}

export function takePushOutcomes(server: string, sessionId: string) {
  const appScope = scope();
  const key = [appScope, "push-metrics"];
  return access(
    "readwrite",
    (saved, store, resource) => {
      if (
        !isActive(saved, server) ||
        saved.sessionId !== sessionId ||
        !resource
      )
        return;
      store.delete(key);
      return resource as PushCounts;
    },
    appScope,
    key,
  );
}

type BackgroundCounts = Partial<Record<BackgroundSyncOutcome, number>>;

export function takeBackgroundSyncOutcomes(server: string, sessionId: string) {
  const appScope = scope();
  const key = [appScope, "background-sync-metrics"];
  return access<BackgroundCounts | undefined>(
    "readwrite",
    (saved, store, resource) => {
      if (
        !isActive(saved, server) ||
        saved.sessionId !== sessionId ||
        !resource
      )
        return;
      store.delete(key);
      return resource;
    },
    appScope,
    key,
  );
}

function countBackgroundSync(
  store: IDBObjectStore,
  appScope: string,
  outcome: BackgroundSyncOutcome,
) {
  const key = [appScope, "background-sync-metrics"];
  const request = store.get(key);
  request.onsuccess = () => {
    const counts = (request.result as BackgroundCounts | undefined) ?? {};
    const count = counts[outcome] ?? 0;
    if (count < maxMetricCount)
      store.put({ ...counts, [outcome]: count + 1 }, key);
  };
}

function storeOfflineSnapshot(
  store: IDBObjectStore,
  key: IDBValidKey,
  snapshot: Snapshot,
) {
  const saved = { ...snapshot, resume: undefined, online: [] };
  if (JSON.stringify(saved).length * 2 > offlineSnapshotByteLimit) {
    store.delete(key);
    return false;
  }
  store.put(saved, key);
  return true;
}

function putSnapshot(
  store: IDBObjectStore,
  session: Pick<
    OfflineAccount,
    "server" | "account" | "expires" | "generation" | "sessionId"
  >,
  snapshot: Snapshot,
  replay?: OfflineAccount["replay"],
) {
  const key = scope();
  const stored = storeOfflineSnapshot(store, [key, "snapshot"], snapshot);
  store.put(
    {
      ...session,
      policy: snapshot.policy_revision,
      instance: snapshot.sync?.instance,
      revision: snapshot.sync?.revision ?? 0,
      ...(stored && replay && { replay }),
    },
    key,
  );
}

export async function beginOfflineAccount(
  server: string,
  snapshot: Snapshot,
  expires: number,
  sessionId?: string,
  attempt = revision,
  colors = false,
  exact = false,
) {
  if (
    attempt !== revision ||
    !Number.isSafeInteger(expires) ||
    expires <= Date.now()
  )
    return;
  const account = snapshot.account_access.id;
  const session = await access("readwrite", (previous, store) => {
    if (attempt !== revision) return;
    const same =
      previous?.server === server &&
      previous.account === account &&
      (sessionId
        ? previous.sessionId === sessionId
        : previous.expires === expires);
    const generation = same ? previous.generation : crypto.randomUUID();
    if (!same) clearResources(store, scope());
    const next = { server, account, expires, generation, sessionId };
    if (
      !same ||
      previous.instance !== snapshot.sync?.instance ||
      previous.revision <= (snapshot.sync?.revision ?? 0)
    )
      putSnapshot(
        store,
        next,
        snapshot,
        snapshot.resume
          ? {
              cursor: snapshot.resume,
              colors,
              exact,
              checked: same ? (previous.replay?.checked ?? 0) : 0,
            }
          : undefined,
      );
    else if (previous.expires !== expires)
      store.put({ ...previous, expires }, scope());
    return next;
  });
  if (attempt === revision) current = session;
}

export async function readOfflineAccount(server: string) {
  const key = scope();
  return access(
    "readonly",
    (saved, _store, snapshot) =>
      isActive(saved, server) && isSnapshot(snapshot) ? snapshot : undefined,
    key,
    [key, "snapshot"],
  );
}

export async function offlineAccountDeadline(server: string) {
  return access("readonly", (saved) =>
    saved?.server === server ? saved.expires : undefined,
  );
}

type SessionEndReason = "remote" | "expired";
export const backgroundSessionEnded = "commonroom-session:ended";

export async function readOfflineSessionEnd(server: string, account?: string) {
  const key = scope();
  return access(
    "readonly",
    (_saved, _store, resource) => {
      const ended = resource as
        | { server: string; account: string; reason: SessionEndReason }
        | undefined;
      if (ended?.server === server && (!account || ended.account === account))
        return ended.reason;
      return undefined;
    },
    key,
    [key, "session-ended"],
  );
}

export async function updateOfflineAccountExpiry(
  server: string,
  account: string,
  sessionId: string,
  expires: number,
) {
  const attempt = revision;
  const updated = await access("readwrite", (saved, store) => {
    if (
      attempt !== revision ||
      saved?.sessionId !== sessionId ||
      saved.server !== server ||
      saved.account !== account
    )
      return;
    if (saved.expires !== expires) store.put({ ...saved, expires }, scope());
    if (current?.generation === saved.generation && current.expires === expires)
      return;
    return {
      server,
      account,
      sessionId,
      expires,
      generation: saved.generation,
    };
  });
  if (updated && attempt === revision) current = updated;
}

export async function saveOfflineSnapshot(server: string, snapshot: Snapshot) {
  const session = current;
  if (
    session?.server !== server ||
    session.account !== snapshot.account_access.id ||
    session.expires <= Date.now()
  )
    return;
  await access("readwrite", (previous, store) => {
    if (previous?.generation !== session.generation || session !== current)
      return;
    const older =
      previous.instance === snapshot.sync?.instance &&
      previous.revision > (snapshot.sync?.revision ?? 0);
    if (!older)
      putSnapshot(
        store,
        session,
        snapshot,
        previous.replay && { ...previous.replay, exact: false },
      );
  });
}

export interface BackgroundPreferences {
  updates: boolean;
  messages: boolean;
  push: boolean;
}

const defaultBackground: BackgroundPreferences = {
  updates: true,
  messages: false,
  push: false,
};

function backgroundKey(appScope: string) {
  return `background-settings:${appScope}`;
}

export async function readBackgroundPreferences(appScope: string) {
  return (
    (await access(
      "readonly",
      (_saved, _store, resource) => {
        if (typeof resource !== "object" || resource === null)
          return defaultBackground;
        return {
          updates: !("updates" in resource) || resource.updates !== false,
          messages: "messages" in resource && resource.messages === true,
          push: "push" in resource && resource.push === true,
        };
      },
      appScope,
      backgroundKey(appScope),
    )) ?? defaultBackground
  );
}

export function updateBackgroundPreferences(
  appScope: string,
  patch: Partial<BackgroundPreferences>,
) {
  return access(
    "readwrite",
    (_saved, store, resource) => {
      const settings = {
        ...defaultBackground,
        ...(resource as Partial<BackgroundPreferences> | undefined),
        ...patch,
      };
      store.put(settings, backgroundKey(appScope));
      return settings;
    },
    appScope,
    backgroundKey(appScope),
  );
}

export function backgroundBuild(appScope: string, build?: string) {
  const key = `background-build:${appScope}`;
  return access(
    build ? "readwrite" : "readonly",
    (_saved, store, resource) => {
      if (build) {
        const current = { build, checked: Date.now() };
        store.put(current, key);
        return current;
      }
      return resource as { build: string; checked: number } | undefined;
    },
    appScope,
    key,
  );
}

export function claimBackgroundReplay(
  appScope: string,
  minInterval: number,
  expectedSession?: string,
) {
  return access(
    "readwrite",
    (saved, store) => {
      const now = Date.now();
      if (!saved?.replay || !saved.sessionId) return "no checkpoint" as const;
      if (saved.expires <= now) return "lease expired" as const;
      if (expectedSession && expectedSession !== saved.sessionId)
        return "session changed" as const;
      if (saved.replay.needsForeground) return "foreground required" as const;
      if (now - saved.replay.checked < minInterval) return "cooldown" as const;
      if (saved.replay.inFlight && now - saved.replay.inFlight < 10_000)
        return "busy" as const;
      const claim = {
        ...saved,
        sessionId: saved.sessionId,
        replay: { ...saved.replay, inFlight: now },
      };
      store.put(claim, appScope);
      return claim;
    },
    appScope,
  );
}

type ReplayClaim = Exclude<
  Awaited<ReturnType<typeof claimBackgroundReplay>>,
  string | undefined
>;

export function finishBackgroundReplay(
  appScope: string,
  claim: ReplayClaim,
  result:
    | "unchanged"
    | "timeout"
    | "failed"
    | "foreground"
    | { ended: SessionEndReason }
    | { cursor: string; frames: unknown[] },
) {
  const key = [appScope, "snapshot"];
  return access(
    "readwrite",
    (saved, store, value) => {
      if (
        saved?.generation !== claim.generation ||
        saved.sessionId !== claim.sessionId
      )
        return;
      if (typeof result === "object" && "ended" in result) {
        store.delete(appScope);
        clearResources(store, appScope);
        store.put(
          {
            server: saved.server,
            account: saved.account,
            reason: result.ended,
          },
          [appScope, "session-ended"],
        );
        return result.ended;
      }
      if (
        saved.replay?.cursor !== claim.replay.cursor ||
        saved.replay.inFlight !== claim.replay.inFlight
      )
        return;
      if (result === "timeout" || result === "failed") {
        store.put(
          { ...saved, replay: { ...saved.replay, inFlight: undefined } },
          appScope,
        );
        countBackgroundSync(store, appScope, result);
        return;
      }
      if (!isActive(saved, claim.server)) return;
      const completed = {
        ...saved.replay,
        inFlight: undefined,
        checked: Date.now(),
      };
      const needsForeground = () => {
        store.put(
          { ...saved, replay: { ...completed, needsForeground: true } },
          appScope,
        );
        countBackgroundSync(store, appScope, "foreground");
        return "foreground required" as const;
      };
      if (result === "foreground" || !isSnapshot(value)) {
        return needsForeground();
      }
      let snapshot = value;
      let cursor = saved.replay.cursor;
      let exact = saved.replay.exact === true;
      const changed = new Set<string>();
      if (result !== "unchanged") {
        cursor = result.cursor;
        const tails = claim.replay.exact
          ? new SocketTails(snapshot)
          : undefined;
        for (const raw of result.frames) {
          const frame = parseFrame(JSON.stringify(raw));
          if (frame?.kind === "read") {
            snapshot = {
              ...snapshot,
              unread: Object.fromEntries(
                Object.entries(snapshot.unread).map(([view, previous]) => {
                  const next = frame.unread[view];
                  return [
                    view,
                    next && next.revision === previous.revision
                      ? next
                      : previous,
                  ];
                }),
              ),
            };
          } else if (
            frame?.kind === "conversation" ||
            frame?.kind === "conversation_delta"
          ) {
            changed.add(frame.id);
            if (
              (snapshot.unread[frame.view]?.revision ?? 0) >
              frame.unread.revision
            )
              continue;
            const update =
              frame.kind === "conversation" ? frame : tails?.apply(frame);
            const next = update && applyConversation(snapshot, update, false);
            if (!next) return needsForeground();
            snapshot = next;
          } else {
            return needsForeground();
          }
        }
        const bounded = boundSnapshot(snapshot);
        exact &&=
          bounded.direct.length === snapshot.direct.length &&
          bounded.rooms.every((room, index) => room === snapshot.rooms[index]);
        if (!storeOfflineSnapshot(store, key, bounded)) {
          return needsForeground();
        }
        for (const id of changed) store.delete([appScope, "history", id]);
        if (changed.size) {
          const indexKey = [appScope, "history-index"];
          const request = store.get(indexKey);
          request.onsuccess = () => {
            const index = request.result as HistoryRecord[] | undefined;
            if (index)
              store.put(
                index.filter(({ id }) => !changed.has(id)),
                indexKey,
              );
          };
        }
      }
      store.put(
        {
          ...saved,
          replay: {
            ...completed,
            cursor,
            exact,
          },
        },
        appScope,
      );
      countBackgroundSync(
        store,
        appScope,
        result === "unchanged" ? "unchanged" : "applied",
      );
      return result === "unchanged" ? "no changes" : "applied";
    },
    appScope,
    key,
  );
}

export async function clearOfflineAccount(server: string, account?: string) {
  const matches = (entry: typeof current) =>
    entry?.server === server &&
    (account === undefined || entry.account === account);
  const generation =
    account !== undefined && matches(current) ? current?.generation : undefined;
  revision++;
  if (matches(current)) current = undefined;
  await access("readwrite", (previous, store) => {
    if (
      matches(previous) &&
      (generation === undefined || previous?.generation === generation)
    ) {
      store.delete(scope());
      clearResources(store, scope());
    }
  });
}

interface MediaGrant {
  url: string;
  info: FileInfo;
  policy: number;
  generation: string;
}

function isActive(
  saved: OfflineAccount | undefined,
  server: string,
): saved is OfflineAccount {
  return saved?.server === server && Date.now() < saved.expires;
}

// Resolve the API base from the installed account, never from message text.
export function pushMediaServer(appScope: string, session: string) {
  return access(
    "readonly",
    (saved) =>
      saved && saved.sessionId === session && isActive(saved, saved.server)
        ? saved.server
        : undefined,
    appScope,
  );
}

export async function offlineMediaAccount(appScope: string, server: string) {
  return access(
    "readonly",
    (saved) =>
      isActive(saved, server)
        ? {
            generation: saved.generation,
            policy: saved.policy,
          }
        : undefined,
    appScope,
  );
}

export async function saveOfflineMedia(
  appScope: string,
  server: string,
  url: string,
  grant: Pick<MediaGrant, "policy" | "generation">,
  info: FileInfo | undefined,
) {
  const key = [appScope, "media"];
  await access(
    "readwrite",
    (saved, store, resource) => {
      if (
        !isActive(saved, server) ||
        saved.generation !== grant.generation ||
        saved.policy !== grant.policy
      )
        return;
      const grants = (resource as MediaGrant[] | undefined) ?? [];
      const next = grants.filter((entry) => entry.url !== url);
      if (info) next.push({ url, info, ...grant });
      store.put(next.slice(-128), key);
    },
    appScope,
    key,
  );
}

export async function readOfflineMedia(
  appScope: string,
  server: string,
  url: string,
) {
  const key = [appScope, "media"];
  return access(
    "readonly",
    (saved, _store, resource) => {
      if (!isActive(saved, server)) return;
      const grants = (resource as MediaGrant[] | undefined) ?? [];
      const grant = grants.find(
        (entry) =>
          entry.url === url &&
          entry.generation === saved.generation &&
          entry.policy === saved.policy,
      );
      if (
        grant &&
        (grant.info.expires === null || grant.info.expires * 1000 > Date.now())
      )
        return grant.info;
      return undefined;
    },
    appScope,
    key,
  );
}

export async function forgetOfflineMedia(
  appScope: string,
  ids: readonly string[],
) {
  const key = [appScope, "media"];
  const affected = new Set(ids);
  await access(
    "readwrite",
    (saved, store, resource) => {
      if (!saved) return;
      const grants = (resource as MediaGrant[] | undefined) ?? [];
      store.put(
        grants.filter(({ info }) => !affected.has(info.media_id)),
        key,
      );
      store.delete([appScope, "media-lists"]);
    },
    appScope,
    key,
  );
}

interface HistoryRecord {
  id: string;
  bytes: number;
  count: number;
  revision: number;
}

export async function saveOfflineHistory(
  server: string,
  page: CachedHistory,
  policy: number,
) {
  const session = current;
  if (session?.server !== server || session.expires <= Date.now()) return;
  const bytes = JSON.stringify(page).length * 2;
  const byteLimit = offlineHistoryByteLimit;
  if (bytes > byteLimit || page.messages.length > 1000) return;
  const key = scope();
  const indexKey = [key, "history-index"];
  await access(
    "readwrite",
    (saved, store, resource) => {
      if (
        !isActive(saved, server) ||
        saved.generation !== session.generation ||
        session !== current
      )
        return;
      const records = (resource as HistoryRecord[] | undefined) ?? [];
      if (
        records.some(
          (record) => record.id === page.id && record.revision > page.revision,
        )
      )
        return;
      const index = records.filter((record) => record.id !== page.id);
      index.push({
        id: page.id,
        bytes,
        count: page.messages.length,
        revision: page.revision,
      });
      let remainingBytes = index.reduce(
        (total, entry) => total + entry.bytes,
        0,
      );
      let remainingMessages = index.reduce(
        (total, entry) => total + entry.count,
        0,
      );
      while (
        index.length > 32 ||
        remainingBytes > byteLimit ||
        remainingMessages > 5000
      ) {
        const evicted = index.shift();
        if (!evicted) break;
        remainingBytes -= evicted.bytes;
        remainingMessages -= evicted.count;
        store.delete([key, "history", evicted.id]);
      }
      store.put(index, indexKey);
      store.put({ page, policy }, [key, "history", page.id]);
    },
    key,
    indexKey,
  );
}

interface OfflineMediaList {
  key: string;
  value: unknown;
  policy: number;
}

export function offlineWriteSession(server: string) {
  return current?.server === server ? current : undefined;
}

export async function saveOfflineMediaList(
  session: ReturnType<typeof offlineWriteSession>,
  key: string,
  value?: unknown,
) {
  if (!session || session !== current || session.expires <= Date.now()) return;
  if (value !== undefined && JSON.stringify(value).length > 128 * 1024) return;
  const app = scope();
  const resourceKey = [app, "media-lists"];
  await access(
    "readwrite",
    (saved, store, resource) => {
      if (
        !isActive(saved, session.server) ||
        saved.generation !== session.generation ||
        session !== current
      )
        return;
      const records = (resource as OfflineMediaList[] | undefined) ?? [];
      const next = records.filter((entry) => entry.key !== key);
      if (value !== undefined) next.push({ key, value, policy: saved.policy });
      store.put(next.slice(-32), resourceKey);
    },
    app,
    resourceKey,
  );
}

export async function readOfflineMediaList<T>(
  server: string,
  key: string,
  validate: (value: unknown) => value is T,
) {
  const app = scope();
  const resourceKey = [app, "media-lists"];
  return access(
    "readonly",
    (saved, _store, resource) => {
      if (!isActive(saved, server)) return undefined;
      const records = (resource as OfflineMediaList[] | undefined) ?? [];
      const result = records.find(
        (entry) => entry.key === key && entry.policy === saved.policy,
      );
      return result && validate(result.value) ? result.value : undefined;
    },
    app,
    resourceKey,
  );
}

export async function readOfflineHistory(
  server: string,
  account: string,
  view: string,
  id: string,
  revision: number,
  policy: number,
) {
  const key = scope();
  return access(
    "readwrite",
    (saved, store, resource) => {
      if (!isActive(saved, server) || saved.account !== account) return;
      const record = resource as
        { page: CachedHistory; policy: number } | undefined;
      if (record?.policy !== policy || record.page.revision !== revision)
        return;
      const indexKey = [key, "history-index"];
      const request = store.get(indexKey);
      request.onsuccess = () => {
        const index = request.result as HistoryRecord[] | undefined;
        const position = index?.findIndex((entry) => entry.id === id) ?? -1;
        if (!index || position < 0 || position === index.length - 1) return;
        index.push(...index.splice(position, 1));
        store.put(index, indexKey);
      };
      return { ...record.page, view };
    },
    key,
    [key, "history", id],
  );
}
