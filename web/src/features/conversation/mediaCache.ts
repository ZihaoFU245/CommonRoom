import { firstPartSize, MediaParts, partSize, partKey } from "./mediaParts.ts";
import { metric, type MediaMetric } from "../../api/clientMetricSchema.ts";
/** Immutable bytes served under bounded, read-only authorization leases. */
import { rangeStream } from "./rangeStream.ts";
import { requestAbort } from "../../api/requestAbort.ts";
import { promiseWithResolvers } from "../../api/promiseWithResolvers.ts";
import { MediaAccess, MediaAccessError } from "./mediaAccess.ts";
import type { Resolution } from "./mediaAccess.ts";
import { mediaFileUrl } from "../../api/mediaFile.ts";
import { NetworkError } from "../../api/networkError.ts";
import {
  offlineMediaAccount,
  offlineMessageByteBudget,
  type DeviceStorageSettings,
  readOfflineMedia,
  saveOfflineMedia,
} from "../../api/offlineAccount.ts";
const cacheName = "commonroom-media";
const recencyCacheName = "commonroom-media-recency";
const byteLimit = 256 * 1024 * 1024;
const entryLimit = 128;
const touchInterval = 60_000;
const fillLimit = 4;
// Bound cloned response bodies waiting for serialized Cache writes as well as disk use.
const fillByteLimit = 256 * 1024 * 1024;
interface MediaCachePolicy {
  bytes: number;
}

const defaultMediaCachePolicy: MediaCachePolicy = {
  bytes: byteLimit,
};

export async function deviceMediaPolicy(
  settings: DeviceStorageSettings,
): Promise<MediaCachePolicy> {
  const estimate = await navigator.storage?.estimate().catch(() => undefined);
  return {
    bytes: Math.max(
      0,
      Math.min(settings.cacheMiB * 1024 * 1024, estimate?.quota ?? Infinity) -
        offlineMessageByteBudget,
    ),
  };
}

function accessedAt(saved?: Response) {
  const value = saved?.headers.get("X-Accessed-At") ?? "";
  const accessed = Number(value);
  return saved?.status === 200 &&
    /^\d+$/u.test(value) &&
    Number.isSafeInteger(accessed)
    ? accessed
    : undefined;
}

// Cache maintenance is optional for a live response. Only browser storage and
// background cancellation failures may be ignored; programming failures escape
// through the worker event's lifetime promise.
function ignoreStorageFailure(error: unknown): void {
  if (
    error instanceof DOMException &&
    [
      "SecurityError",
      "QuotaExceededError",
      "UnknownError",
      "AbortError",
      "TimeoutError",
    ].includes(error.name)
  )
    return;
  throw error;
}

// Coordinate disk budgets across worker replacement and other same-origin tabs.
// Older/storage-limited browsers retain the instance's serialized write fallback.
function maintain(name: string, work: () => Promise<void>): Promise<void> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks ? locks.request(name, work) : work();
}
interface Fill {
  done: Promise<void>;
  size: number;
  release: () => void;
}
type Metadata = Resolution["info"];
// Active consumers may need longer than two minutes on slow connections. Start
// the background-fill budget only when the original request is cancelled.
function fillCancellation(parent: AbortSignal) {
  const controller = new AbortController();
  let deadline: ReturnType<typeof requestAbort> | undefined;
  const expire = () => controller.abort(deadline?.signal.reason);
  const detach = () => {
    deadline = requestAbort(120_000);
    deadline.signal.addEventListener("abort", expire, { once: true });
  };
  if (parent.aborted) detach();
  else parent.addEventListener("abort", detach, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      parent.removeEventListener("abort", detach);
      deadline?.signal.removeEventListener("abort", expire);
      deadline?.dispose();
    },
  };
}
async function waitForFill<T>(work: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let abort = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abort = () => {
          const reason: unknown = signal.reason;
          reject(
            reason instanceof Error
              ? reason
              : new DOMException("Request aborted", "AbortError"),
          );
        };
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
// Cached bytes are disposable. Reject incompatible records without decoding or
// buffering their bodies; current authorization supplies presentation headers.
interface CachedFile {
  body: ReadableStream<Uint8Array>;
  size: number;
}
function cachedFile(response: Response): CachedFile | undefined {
  const length = response.headers.get("Content-Length") ?? "";
  const size = Number(length);
  const body = response.body;
  return response.status === 200 &&
    body !== null &&
    /^[1-9]\d*$/u.test(length) &&
    Number.isSafeInteger(size) &&
    size <= byteLimit &&
    !!response.headers.get("Content-Type") &&
    !response.headers.has("Content-Range") &&
    !response.headers.has("Content-Encoding")
    ? { body, size }
    : undefined;
}
function headers(info: Metadata, download: boolean): Headers {
  const inline =
    !download &&
    (/^image\/(png|jpeg|gif|webp|avif)$/u.test(info.content_type) ||
      /^(audio|video)\//u.test(info.content_type));
  return new Headers({
    "Content-Type": info.content_type,
    "Content-Disposition": inline
      ? "inline"
      : `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(info.filename).replace(/['()*]/gu, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
  });
}
function byteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    start >= size
  ) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }
  return { start, end };
}

/** Cache reads receive validated complete bytes, so range logic trusts their size. */
function cachedResponse(
  file: CachedFile,
  output: Headers,
  range: string | null,
  signal: AbortSignal,
): Response | undefined {
  if (!range) {
    output.set("Content-Length", String(file.size));
    return new Response(file.body, { headers: output });
  }
  const bounds = byteRange(range, file.size);
  if (!bounds) return undefined;
  if (bounds instanceof Response) {
    file.body.cancel().catch(() => {});
    return bounds;
  }
  const { start, end } = bounds;
  output.set("Content-Length", String(end - start + 1));
  output.set("Content-Range", `bytes ${start}-${end}/${file.size}`);
  return new Response(rangeStream(file.body, start, end, signal), {
    status: 206,
    headers: output,
  });
}

// Native Cache Storage on secure pages, or bounded tab-local storage on HTTP.
export type MediaCacheStore = Pick<Cache, "match" | "put" | "delete" | "keys">;
export interface MediaCacheStorage {
  open(name: string): Promise<MediaCacheStore>;
}

export class MediaCache {
  private readonly parts = new MediaParts();
  private writes: Promise<void> = Promise.resolve();
  private readonly fills = new Map<string, Fill>();
  private fillingBytes = 0;
  private readonly touched = new Map<string, number>();
  private readonly persistedAt = new Map<string, number>();
  private readonly recencyWrites = new Set<string>();
  private recencyFlush: Promise<void> | undefined;
  private index: { sizes: Map<string, number>; bytes: number } | null = null;
  private readonly retries = new Map<
    string,
    { token: string; done: Promise<void> }
  >();
  private readonly storage: MediaCacheStorage;
  private readonly network: typeof fetch;
  private readonly access: MediaAccess;
  private readonly offlineScope: string | undefined;
  private readonly cacheName: string;
  private readonly recencyCacheName: string;
  private policy = defaultMediaCachePolicy;
  private get entryLimit() {
    return Math.max(32, Math.ceil(this.policy.bytes / (2 * 1024 * 1024)));
  }
  constructor(
    storage: MediaCacheStorage,
    network: typeof fetch = (...args) => fetch(...args),
    offlineScope?: string,
  ) {
    this.storage = storage;
    this.network = network;
    this.access = new MediaAccess(network);
    this.offlineScope = offlineScope;
    const path = offlineScope && new URL(offlineScope).pathname;
    const suffix = path && path !== "/" ? `:${path}` : "";
    this.cacheName = cacheName + suffix;
    this.recencyCacheName = recencyCacheName + suffix;
  }
  private reserve(key: string, size: number): Fill | undefined {
    if (
      this.fills.size >= fillLimit ||
      this.fillingBytes + size > fillByteLimit
    )
      return undefined;
    const { promise: done, resolve: finish } = promiseWithResolvers<void>();
    const fill: Fill = {
      done,
      size,
      release: () => {
        if (this.fills.get(key) !== fill) return;
        this.fills.delete(key);
        this.fillingBytes -= fill.size;
        finish();
      },
    };
    this.fills.set(key, fill);
    this.fillingBytes += size;
    return fill;
  }
  private async read(
    cache: MediaCacheStore,
    key: string,
    info: Metadata,
    initial?: { saved: Response | undefined },
  ) {
    const decode = (response: Response) =>
      response.headers.get("Content-Type") === info.content_type
        ? cachedFile(response)
        : undefined;
    let saved = initial ? initial.saved : await cache.match(key);
    let file = saved && decode(saved);
    if (!saved || file) return file;
    saved.body?.cancel().catch(() => {});
    // Recheck under the write lock: another worker may have replaced the record.
    const work = this.writes.then(() =>
      maintain(this.cacheName, async () => {
        saved = await cache.match(key);
        file = saved && decode(saved);
        if (!saved || file) return;
        saved.body?.cancel().catch(() => {});
        await cache.delete(key);
        this.forget(key);
        await this.storage
          .open(this.recencyCacheName)
          .then((recency) => recency.delete(key))
          .catch(ignoreStorageFailure);
        saved = undefined;
      }),
    );
    this.writes = work.catch(() => {
      this.index = null;
    });
    await work;
    return file;
  }
  // Reconcile keys across overlapping worker lifetimes, reusing known sizes.
  // Listing keys is cheap compared with reading every cached response on insert.
  private async accounting(cache: MediaCacheStore) {
    const sizes = new Map<string, number>();
    let bytes = 0;
    for (const key of await cache.keys()) {
      let size = this.index?.sizes.get(key.url);
      if (size === undefined) {
        const saved = await cache.match(key);
        if (!saved) continue;
        size = cachedFile(saved)?.size;
        saved.body?.cancel().catch(() => {});
        if (size === undefined) {
          await cache.delete(key);
          continue;
        }
      }
      sizes.set(key.url, size);
      bytes += size;
    }
    this.index = { sizes, bytes };
    return this.index;
  }
  private forget(key: string) {
    if (!this.index) return;
    this.index.bytes -= this.index.sizes.get(key) ?? 0;
    this.index.sizes.delete(key);
  }
  private remember(key: string, size: number) {
    if (!this.index) return;
    this.forget(key);
    this.index.sizes.set(key, size);
    this.index.bytes += size;
  }
  private touch(key: string, keepAlive: (work: Promise<void>) => void): void {
    const now = Date.now();
    const previous = this.persistedAt.get(key);
    this.touched.delete(key);
    this.touched.set(key, now);
    if (this.touched.size > this.entryLimit) {
      const oldest = this.touched.keys().next().value;
      if (oldest !== undefined) {
        this.touched.delete(oldest);
        this.persistedAt.delete(oldest);
      }
    }
    if (
      (previous !== undefined && now - previous < touchInterval) ||
      this.recencyWrites.has(key) ||
      this.recencyWrites.size >= this.entryLimit
    )
      return;
    this.persistedAt.set(key, now);
    this.recencyWrites.add(key);
    if (!this.recencyFlush) {
      // One admitted flush owns the bounded queue and its worker lifetime. Only
      // timestamps change; immutable bodies and cross-worker reconciliation stay separate.
      const work = this.writes
        .then(() =>
          maintain(this.cacheName, async () => {
            const recency = await this.storage.open(this.recencyCacheName);
            while (this.recencyWrites.size) {
              const batch = [...this.recencyWrites];
              for (const key of batch)
                await recency.put(
                  key,
                  new Response(null, {
                    headers: {
                      "X-Accessed-At": String(this.touched.get(key) ?? now),
                    },
                  }),
                );
              // Bound metadata even when the browser independently evicts bodies.
              const records = await recency.keys();
              for (const record of records.slice(
                0,
                Math.max(0, records.length - this.entryLimit),
              ))
                await recency.delete(record);
              for (const key of batch) this.recencyWrites.delete(key);
            }
          }),
        )
        .catch((error: unknown) => {
          for (const key of this.recencyWrites) this.persistedAt.delete(key);
          ignoreStorageFailure(error);
        })
        .finally(() => {
          this.recencyWrites.clear();
          this.recencyFlush = undefined;
        });
      this.recencyFlush = work;
      this.writes = work.catch(() => {});
    }
    keepAlive(this.recencyFlush);
  }
  private async evict(
    cache: MediaCacheStore,
    index: { sizes: Map<string, number>; bytes: number },
    size: number,
  ) {
    const needsSpace = () =>
      index.sizes.size + (size > 0 ? 1 : 0) > this.entryLimit ||
      index.bytes + size > this.policy.bytes;
    if (!needsSpace()) return;
    const keys = [...index.sizes.keys()];
    const timestamps = new Map<string, number>();
    let recency: MediaCacheStore | undefined;
    try {
      recency = await this.storage.open(this.recencyCacheName);
      const records = recency;
      // Read/rank once per insertion, even if a large object evicts many files.
      for (const [key, accessed] of await Promise.all(
        keys.map(async (key): Promise<[string, number]> => {
          const saved = await records.match(key);
          const accessed = accessedAt(saved);
          if (saved && accessed === undefined) await records.delete(key);
          return [key, Math.max(this.touched.get(key) ?? 0, accessed ?? 0)];
        }),
      ))
        timestamps.set(key, accessed);
      const ranks = new Map(
        [...this.touched.keys()].map((key, rank) => [key, rank]),
      );
      keys.sort(
        (a, b) =>
          (timestamps.get(a) ?? 0) - (timestamps.get(b) ?? 0) ||
          (ranks.get(a) ?? -1) - (ranks.get(b) ?? -1),
      );
      // Browser eviction and overlapping workers may leave orphaned metadata.
      for (const key of await recency.keys())
        if (!index.sizes.has(key.url)) await recency.delete(key);
    } catch (error) {
      ignoreStorageFailure(error);
      /* Storage failure falls back to insertion order. */
    }
    for (const key of keys) {
      if (!needsSpace()) break;
      await cache.delete(key);
      this.forget(key);
      this.touched.delete(key);
      this.persistedAt.delete(key);
      await recency?.delete(key).catch(ignoreStorageFailure);
    }
  }
  trimToBudget() {
    const work = this.writes.then(() =>
      maintain(this.cacheName, async () => {
        const cache = await this.storage.open(this.cacheName);
        const index = await this.accounting(cache);
        await this.evict(cache, index, 0);
      }),
    );
    this.writes = work.catch(() => {
      this.index = null;
    });
    return work;
  }
  configure(policy: MediaCachePolicy) {
    this.policy = policy;
  }
  async usageBytes() {
    // Keep read-only usage outside the write queue.
    let bytes = 0;
    const cache = await this.storage.open(this.cacheName);
    const keys = await cache.keys();
    for (let offset = 0; offset < keys.length; offset += 32) {
      await Promise.all(
        keys.slice(offset, offset + 32).map(async (key) => {
          const saved = await cache.match(key);
          const size = saved && cachedFile(saved)?.size;
          saved?.body?.cancel().catch(() => {});
          bytes += size ?? 0;
        }),
      );
    }
    return bytes;
  }
  purge() {
    const work = this.writes.then(() =>
      maintain(this.cacheName, async () => {
        const [cache, recency] = await Promise.all([
          this.storage.open(this.cacheName),
          this.storage.open(this.recencyCacheName),
        ]);
        for (const key of await cache.keys()) await cache.delete(key);
        for (const key of await recency.keys()) await recency.delete(key);
        this.index = null;
        this.touched.clear();
        this.persistedAt.clear();
      }),
    );
    this.writes = work.catch(() => {
      this.index = null;
    });
    return work;
  }
  invalidate(ids?: readonly string[]): void {
    this.access.clear(ids);
  }
  async resolve(
    href: string,
    refresh = false,
    download = false,
    forceLink = false,
  ): Promise<Resolution> {
    return this.authorize(href, forceLink, refresh, download);
  }
  private async authorize(
    href: string,
    forceLink: boolean,
    refresh: boolean,
    download: boolean,
    observe?: (metric: MediaMetric, started?: number) => void,
    allowOfflineParts = false,
  ): Promise<Resolution & { offline?: true }> {
    const scope = this.offlineScope;
    const file = scope && mediaFileUrl(href);
    if (!scope || !file)
      return this.access.load(href, forceLink, refresh, download, observe);
    const key = new URL(file.url.pathname, file.url).href;
    const grant = await offlineMediaAccount(scope, file.base);
    try {
      if (navigator.onLine === false) throw new NetworkError();
      const result = await this.access.load(
        href,
        forceLink,
        refresh,
        download,
        observe,
      );
      if (grant)
        await saveOfflineMedia(
          scope,
          file.base,
          key,
          grant,
          result.info.expired || result.info.unavailable
            ? undefined
            : result.info,
        );
      return result;
    } catch (error) {
      if (
        grant &&
        error instanceof MediaAccessError &&
        [401, 403, 404, 410].includes(error.status)
      )
        await saveOfflineMedia(scope, file.base, key, grant, undefined);
      if (!(error instanceof NetworkError)) throw error;
      const info =
        (!forceLink || allowOfflineParts) &&
        (await readOfflineMedia(scope, file.base, key));
      if (!info)
        throw new MediaAccessError(
          503,
          "This file is unavailable offline. Reconnect and try again.",
        );
      const refreshAt = Date.now() + 30_000;
      return {
        info,
        expiresAt: refreshAt,
        renewAt: refreshAt,
        linkExpiresAt: 0,
        offline: true,
      };
    }
  }
  private async download(
    url: URL,
    range: string | null,
    signal: AbortSignal,
    resolution: Resolution,
  ): Promise<Response> {
    if (!resolution.url || resolution.linkExpiresAt <= Date.now())
      resolution = await waitForFill(
        this.resolve(
          url.href,
          false,
          url.searchParams.get("download") === "true",
          true,
        ),
        signal,
      );
    if (!resolution.url) return new Response(null, { status: 410 });
    return this.network(resolution.url, {
      credentials: "omit",
      cache: "no-store",
      mode: "cors",
      headers: range ? { Range: range } : {},
      signal,
    });
  }
  private async repair(
    cache: MediaCacheStore,
    key: string,
    token: string,
    size: number,
    signal: AbortSignal,
  ) {
    let repair = this.retries.get(key);
    if (repair?.token !== token) {
      await waitForFill(this.fills.get(key)?.done ?? Promise.resolve(), signal);
      const done = this.writes.then(() =>
        maintain(this.cacheName, async () => {
          await cache.delete(key);
          this.forget(key);
          // A retry after interruption must retain all completed parts.
          // Only a fully cached object could have failed decoding as a whole.
          if (!this.offlineScope || size <= firstPartSize) return;
          const keys = new Set((await cache.keys()).map((item) => item.url));
          const step = partSize(size);
          for (let at = 0; at < size; at += step)
            if (!keys.has(partKey(key, size, at))) return;
          for (let at = 0; at < size; at += step) {
            const part = partKey(key, size, at);
            await cache.delete(part);
            this.forget(part);
          }
        }),
      );
      this.writes = done.catch(() => {});
      repair = { token, done };
      this.retries.delete(key);
      this.retries.set(key, repair);
      if (this.retries.size > entryLimit) {
        const oldest = this.retries.keys().next().value;
        if (oldest !== undefined) this.retries.delete(oldest);
      }
    }
    await repair.done;
  }
  // Continue a previously started file only. Do not fetch unrelated history
  // or turn a seek into an unsolicited download of the beginning of a video.
  async resumePending(server: string) {
    const cache = await this.storage.open(this.cacheName);
    const keys = new Set((await cache.keys()).map((item) => item.url));
    const checked = new Set<string>();
    for (const key of [...keys].reverse()) {
      const file = mediaFileUrl(key);
      const match = /^\?part=(\d+)-(\d+)$/u.exec(new URL(key).search);
      if (!file || file.base !== server || file.kind !== "media" || !match)
        continue;
      const size = Number(match[1]);
      if (
        !Number.isSafeInteger(size) ||
        size <= firstPartSize ||
        size > this.policy.bytes
      )
        continue;
      const url = new URL(file.url.pathname, file.url);
      if (
        checked.has(url.href) ||
        keys.has(url.href) ||
        !keys.has(partKey(url.href, size, 0))
      )
        continue;
      checked.add(url.href);
      const step = partSize(size);
      let offset = 0;
      while (offset < size && keys.has(partKey(url.href, size, offset)))
        offset += step;
      if (offset >= size) continue;
      const end = Math.min(size, offset + 2 * 1024 * 1024) - 1;
      const request = new Request(url, {
        headers: { Range: `bytes=${offset}-${end}` },
      });
      const response = await this.respond(
        request,
        url,
        () => {},
        true,
        undefined,
        (info) => info.size === size,
      );
      if (response.status === 206) await response.arrayBuffer();
      else await response.body?.cancel();
      return;
    }
  }

  private savePart(
    cache: MediaCacheStore,
    key: string,
    type: string,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    const work = this.writes
      .then(() =>
        maintain(this.cacheName, async () => {
          if (bytes.length > this.policy.bytes) return;
          const index = await this.accounting(cache);
          this.forget(key);
          await this.evict(cache, index, bytes.length);
          await cache.put(
            key,
            new Response(bytes, {
              headers: {
                "Content-Length": String(bytes.length),
                "Content-Type": type,
              },
            }),
          );
          this.remember(key, bytes.length);
          this.touch(key, () => {});
        }),
      )
      .catch((error: unknown) => {
        this.index = null;
        ignoreStorageFailure(error);
      });
    this.writes = work.catch(() => {});
    return work;
  }

  async respond(
    request: Request,
    url: URL,
    keepAlive: (work: Promise<void>) => void,
    retry = true,
    observe?: (metric: MediaMetric, started?: number) => void,
    accept?: (info: Metadata) => boolean,
  ): Promise<Response> {
    const started = observe ? performance.now() : undefined;
    const key = new URL(url.pathname, url);
    let cache: MediaCacheStore | undefined;
    let cached: Response | undefined;
    try {
      cache = await this.storage.open(this.cacheName);
      cached = await cache.match(key.href);
    } catch {
      cache = undefined;
      cached = undefined;
      this.index = null;
    }
    const token = url.searchParams.get("retry");
    let resolution: Resolution & { offline?: true };
    try {
      resolution = await waitForFill(
        this.authorize(
          url.href,
          !cached || cachedFile(cached) === undefined,
          false,
          url.searchParams.get("download") === "true",
          observe,
          true,
        ),
        request.signal,
      );
    } catch (error) {
      cached?.body?.cancel().catch(() => {});
      if (
        retry &&
        !request.signal.aborted &&
        error instanceof DOMException &&
        error.name === "AbortError"
      )
        return this.respond(request, url, keepAlive, false, observe, accept);
      if (error instanceof MediaAccessError)
        return new Response(null, { status: error.status });
      throw error;
    }
    // A retry can repair persisted bytes after successful online authorization.
    // Keep the only complete copy when the request is using an offline grant.
    if (cache && token !== null && !resolution.offline) {
      cached?.body?.cancel().catch(() => {});
      cached = undefined;
      try {
        await this.repair(
          cache,
          key.href,
          token,
          resolution.info.size,
          request.signal,
        );
        cached = await cache.match(key.href);
      } catch {
        cache = undefined;
        this.index = null;
      }
    }
    const info = resolution.info;
    if (info.expired || info.unavailable) {
      cached?.body?.cancel().catch(() => {});
      return new Response(null, { status: 410 });
    }
    if (accept && !accept(info)) {
      cached?.body?.cancel().catch(() => {});
      return new Response(null, { status: 406 });
    }
    const output = headers(info, url.searchParams.get("download") === "true");
    const requestedRange = request.headers.get("Range");
    // A small media probe and a later full read share a single whole-file fill.
    const smallRange =
      requestedRange &&
      this.offlineScope &&
      cache &&
      info.size <= Math.min(firstPartSize, this.policy.bytes)
        ? byteRange(requestedRange, info.size)
        : undefined;
    if (smallRange instanceof Response) {
      cached?.body?.cancel().catch(() => {});
      return smallRange;
    }
    const range = smallRange ? null : requestedRange;
    // Persistent workers keep independently usable pieces. Tab-local HTTP
    // storage and small files retain the single-request streaming path.
    const segmented =
      this.offlineScope &&
      info.size > firstPartSize &&
      partSize(info.size) <= this.policy.bytes;
    let reservation: Fill | undefined;
    let cancellation: ReturnType<typeof requestAbort> | undefined;
    if (cache) {
      try {
        let saved = await this.read(cache, key.href, info, { saved: cached });
        if (!saved && !range && !segmented) {
          // Reserve before the network await so simultaneous misses share the fill.
          // Waiters share one read authorization lease.
          const filling = this.fills.get(key.href);
          if (filling) {
            await waitForFill(filling.done, request.signal);
            request.signal.throwIfAborted();
            saved = await this.read(cache, key.href, info);
          } else if (this.index?.sizes.has(key.href)) {
            // The previous writer can finish during the authorization await.
            saved = await this.read(cache, key.href, info);
            if (!saved) this.forget(key.href);
          }
          if (
            !saved &&
            !this.fills.has(key.href) &&
            info.size <= Math.min(byteLimit, this.policy.bytes)
          ) {
            reservation = this.reserve(key.href, info.size);
          }
        }
        if (saved) {
          const hit = cachedResponse(
            saved,
            output,
            requestedRange,
            request.signal,
          );
          if (hit) {
            observe?.(metric.mediaBytesReused, started);
            this.touch(key.href, keepAlive);
            return hit;
          }
          saved.body.cancel().catch(() => {});
        }
      } catch {
        cached?.body?.cancel().catch(() => {});
        reservation?.release();
        reservation = undefined;
        cache = undefined;
        this.index = null;
      }
    }
    if (cache && segmented) {
      const bounds = range
        ? byteRange(range, info.size)
        : { start: 0, end: info.size - 1 };
      if (bounds instanceof Response) return bounds;
      if (bounds) {
        const { start, end } = bounds;
        const target = cache;
        if (resolution.offline) {
          const keys = new Set((await cache.keys()).map((item) => item.url));
          const step = partSize(info.size);
          for (let at = start - (start % step); at <= end; at += step)
            if (!keys.has(partKey(key.href, info.size, at)))
              return new Response(null, { status: 503 });
        }
        const body = this.parts.stream(
          {
            cache: target,
            file: key.href,
            size: info.size,
            type: info.content_type,
            fetch: async (bytes, signal) => {
              if (resolution.offline) throw new Error("Missing offline bytes.");
              const response = await this.download(
                url,
                bytes,
                signal,
                resolution,
              );
              observe?.(metric.mediaBytesFetched, started);
              return response;
            },
            save: (part, bytes) =>
              this.savePart(target, part, info.content_type, bytes),
            hit: (part) => {
              observe?.(metric.mediaBytesReused, started);
              this.touch(part, () => {});
            },
          },
          start,
          end,
          request.signal,
        );
        output.set("Content-Length", String(end - start + 1));
        if (range)
          output.set("Content-Range", `bytes ${start}-${end}/${info.size}`);
        return new Response(body, {
          status: range ? 206 : 200,
          headers: output,
        });
      }
    }
    try {
      request.signal.throwIfAborted();
      if (resolution.offline) return new Response(null, { status: 503 });
      // Once admitted, a bounded whole-object fill survives a virtual row's
      // cancellation. Remounts wait for its persistent bytes instead of restarting.
      if (reservation) cancellation = fillCancellation(request.signal);
      const signal = cancellation?.signal ?? request.signal;
      const response = await this.download(url, range, signal, resolution);
      if (!response.ok || (response.status !== 200 && response.status !== 206))
        return response;
      observe?.(metric.mediaBytesFetched, started);
      let contentRange = response.headers.get("Content-Range");
      // Content-Length is CORS-safelisted; older bucket CORS policies may hide
      // Content-Range. Reconstruct only an unambiguous single-byte-range response.
      if (response.status === 206 && !contentRange && range) {
        const match = /^bytes=(\d*)-(\d*)$/u.exec(range);
        const length = Number(response.headers.get("Content-Length"));
        if (match && (match[1] || match[2]) && length > 0) {
          const start = match[1]
            ? Number(match[1])
            : Math.max(0, info.size - Number(match[2]));
          const end = start + length - 1;
          if (Number.isSafeInteger(start) && start >= 0 && end < info.size)
            contentRange = `bytes ${start}-${end}/${info.size}`;
        }
      }
      if (response.status === 206 && !contentRange) return response;
      const size =
        Number(response.headers.get("Content-Length")) ||
        (response.status === 200 ? info.size : 0);
      if (Number.isSafeInteger(size) && size > 0)
        output.set("Content-Length", String(size));
      if (contentRange) output.set("Content-Range", contentRange);
      const result = new Response(response.body, {
        status: response.status,
        headers: output,
      });
      if (
        cache &&
        reservation &&
        !range &&
        response.status === 200 &&
        size > 0 &&
        this.fillingBytes + size - reservation.size <= fillByteLimit
      ) {
        const target = cache;
        const fill = reservation;
        const deadline = cancellation;
        // Cache only whole objects: seeking cannot fill the cache with overlapping
        // fragments. Serialized writes and recency touches share one order.
        const copy = new Response(result.clone().body, { headers: output });
        this.fillingBytes += size - fill.size;
        fill.size = size;
        reservation = undefined;
        const work = this.writes
          .then(() =>
            maintain(this.cacheName, async () => {
              if (size > Math.min(byteLimit, this.policy.bytes)) {
                copy.body?.cancel().catch(() => {});
                return;
              }
              const index = await this.accounting(target);
              // Concurrent misses may already have filled this key.
              await target.delete(key.href);
              this.forget(key.href);
              await this.evict(target, index, size);
              await target.put(key.href, copy);
              this.remember(key.href, size);
              this.touch(key.href, keepAlive);
            }),
          )
          .catch((error: unknown) => {
            this.index = null;
            // Discard the tee branch if Cache rejects before reading its body.
            // Otherwise the continuing download can buffer into an unused copy.
            if (!copy.bodyUsed) copy.body?.cancel().catch(() => {});
            /* Quota/eviction failures must not break a download. */
            ignoreStorageFailure(error);
          });
        this.writes = work.catch(() => {});
        cancellation = undefined;
        keepAlive(
          work.finally(() => {
            deadline?.dispose();
            fill.release();
          }),
        );
      }
      if (smallRange && result.status === 200 && result.body && size > 0) {
        return (
          cachedResponse(
            { body: result.body, size },
            output,
            requestedRange,
            request.signal,
          ) ?? result
        );
      }
      return result;
    } finally {
      cancellation?.dispose();
      reservation?.release();
    }
  }
}
