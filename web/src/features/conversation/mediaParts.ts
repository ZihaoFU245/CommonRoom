import { requestAbort } from "../../api/requestAbort.ts";
import type { MediaCacheStore } from "./mediaCache.ts";

// Stable boundaries let playback, downloads and previews share identical keys.
export const firstPartSize = 256 * 1024;
export function partSize(size: number) {
  return size <= 2 * 1024 * 1024 ? firstPartSize : 2 * 1024 * 1024;
}

export function partKey(file: string, size: number, offset: number) {
  return `${file}?part=${size}-${offset}`;
}

interface PartSource {
  cache: MediaCacheStore;
  file: string;
  size: number;
  type: string;
  fetch: (range: string, signal: AbortSignal) => Promise<Response>;
  save: (key: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
  hit: (key: string) => void;
}

async function loadPart(source: PartSource, key: string, start: number) {
  const end = Math.min(start + partSize(source.size), source.size) - 1;
  const length = end - start + 1;
  const saved = await source.cache.match(key).catch(() => undefined);
  if (
    saved &&
    saved.status === 200 &&
    saved.headers.get("Content-Type") === source.type &&
    saved.headers.get("Content-Length") === String(length)
  ) {
    const bytes = await saved.arrayBuffer().catch(() => undefined);
    if (bytes?.byteLength === length) {
      source.hit(key);
      return new Uint8Array(bytes);
    }
  } else saved?.body?.cancel().catch(() => {});

  // One consumer leaving must not cancel a shared part. Never persist an
  // incomplete response or mistake a server ignoring Range for a fragment.
  const deadline = requestAbort(120_000);
  try {
    const response = await source.fetch(
      `bytes=${start}-${end}`,
      deadline.signal,
    );
    const range = response.headers.get("Content-Range");
    const declared = response.headers.get("Content-Length");
    if (
      response.status !== 206 ||
      !response.body ||
      (range !== null && range !== `bytes ${start}-${end}/${source.size}`) ||
      (declared !== null && declared !== String(length)) ||
      response.headers.has("Content-Encoding")
    ) {
      await response.body?.cancel();
      throw new Error("Invalid media range response.");
    }
    const reader = response.body.getReader();
    const bytes = new Uint8Array(length);
    let used = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (used + value.length > length)
          throw new Error("Oversized media range.");
        bytes.set(value, used);
        used += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (used !== length) throw new Error("Incomplete media range.");
    await source.save(key, bytes);
    return bytes;
  } finally {
    deadline.dispose();
  }
}

export class MediaParts {
  private readonly pending = new Map<string, Promise<Uint8Array>>();
  private get(source: PartSource, start: number) {
    const key = partKey(source.file, source.size, start);
    const existing = this.pending.get(key);
    if (existing) return existing;
    const load = () => loadPart(source, key, start);
    const locks = globalThis.navigator?.locks;
    const work = (
      locks ? locks.request("commonroom-part:" + key, load) : load()
    ).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  stream(source: PartSource, start: number, end: number, signal: AbortSignal) {
    const step = partSize(source.size);
    let offset = start - (start % step);
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          signal.throwIfAborted();
          const bytes = await this.get(source, offset);
          signal.throwIfAborted();
          controller.enqueue(
            bytes.subarray(Math.max(0, start - offset), end - offset + 1),
          );
          offset += step;
          if (offset > end) controller.close();
        },
      },
      { highWaterMark: 0 },
    );
  }
}
