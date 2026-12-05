import { isSnapshot, type Snapshot } from "./protocol.ts";
import type { FileInfo } from "../features/conversation/mediaAccess.ts";
import type { CachedHistory } from "../features/conversation/historyCache.ts";
import { maxMetricCount } from "./clientMetricSchema.ts";

interface OfflineAccount {
  server: string;
  account: string;
  expires: number;
  generation: string;
  sessionId?: string | undefined;
  policy: number;
  instance?: string | undefined;
  revision: number;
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

function snapshotForOffline(snapshot: Snapshot) {
  return { ...snapshot, resume: undefined, online: [] };
}

function putSnapshot(
  store: IDBObjectStore,
  session: Pick<
    OfflineAccount,
    "server" | "account" | "expires" | "generation" | "sessionId"
  >,
  snapshot: Snapshot,
) {
  const key = scope();
  store.put(
    {
      ...session,
      policy: snapshot.policy_revision,
      instance: snapshot.sync?.instance,
      revision: snapshot.sync?.revision ?? 0,
    },
    key,
  );
  store.put(snapshotForOffline(snapshot), [key, "snapshot"]);
}

export async function beginOfflineAccount(
  server: string,
  snapshot: Snapshot,
  expires: number,
  sessionId?: string,
  attempt = revision,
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
      putSnapshot(store, next, snapshot);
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
    if (!older) putSnapshot(store, session, snapshot);
  });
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
  const byteLimit = 16 * 1024 * 1024;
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
    "readonly",
    (saved, _store, resource) => {
      if (!isActive(saved, server) || saved.account !== account) return;
      const record = resource as
        { page: CachedHistory; policy: number } | undefined;
      if (record?.policy === policy && record.page.revision === revision)
        return { ...record.page, view };
      return undefined;
    },
    key,
    [key, "history", id],
  );
}
