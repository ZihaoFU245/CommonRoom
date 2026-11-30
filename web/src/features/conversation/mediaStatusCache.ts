import { recordClientMetric } from "../../api/clientMetrics.ts";
import { metric } from "../../api/clientMetricSchema.ts";
import type { MediaInfo } from "../../api/media.ts";

interface AsciiCheck {
  value?: boolean;
  pending?: Promise<boolean>;
}

interface Entry {
  info?: MediaInfo;
  pending?: Promise<MediaInfo>;
  ascii?: AsciiCheck;
}

// Presentation metadata only. Never use these records to authorize file bytes.
// Keep in-flight ownership here so virtual unmounts cannot restart the request.
class MediaStatusCache {
  private readonly entries = new Map<string, Entry>();

  private retain(key: string, entry: Entry) {
    if (!this.entries.delete(key) && this.entries.size >= 128) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, entry);
  }

  clear(ids?: readonly string[]) {
    for (const key of this.entries.keys()) {
      if (ids && !ids.some((id) => key.endsWith(id))) continue;
      this.entries.delete(key);
    }
  }

  peek(key: string): MediaInfo | undefined {
    const info = this.entries.get(key)?.info;
    return info &&
      (info.expired ||
        info.expires === null ||
        info.expires * 1000 > Date.now())
      ? info
      : undefined;
  }

  peekAscii(key: string): boolean | undefined {
    return this.entries.get(key)?.ascii?.value;
  }

  loadAscii(key: string, readPrefix: () => Promise<boolean>): Promise<boolean> {
    const entry = this.entries.get(key) ?? {};
    this.retain(key, entry);
    const ascii = (entry.ascii ??= {});
    if (ascii.value !== undefined) return Promise.resolve(ascii.value);
    if (ascii.pending) return ascii.pending;
    // The bounded read can finish across virtual unmounts. Only the prefix
    // classification is retained, and media invalidation drops it with metadata.
    ascii.pending = readPrefix()
      .then((value) => {
        ascii.value = value;
        return value;
      })
      .finally(() => {
        delete ascii.pending;
      });
    return ascii.pending;
  }

  load(
    key: string,
    fetchInfo: () => Promise<MediaInfo>,
    refresh = false,
  ): Promise<MediaInfo> {
    const previous = this.entries.get(key);
    if (!refresh && previous?.pending) {
      recordClientMetric(metric.mediaStatusJoined);
      return previous.pending;
    }
    const info = this.peek(key);
    if (!refresh && info) {
      recordClientMetric(metric.mediaStatusReused);
      this.retain(key, { ...previous, info });
      return Promise.resolve(info);
    }
    const entry: Entry = {
      ...(previous?.info ? { info: previous.info } : {}),
      ...(previous?.ascii ? { ascii: previous.ascii } : {}),
    };
    recordClientMetric(metric.mediaStatusFetched);
    const pending = fetchInfo().then(
      (value) => {
        if (this.entries.get(key) === entry) {
          delete entry.pending;
          entry.info = value;
        }
        return value;
      },
      (error: unknown) => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw error;
      },
    );
    entry.pending = pending;
    this.retain(key, entry);
    return pending;
  }
}

export const mediaStatusCache = new MediaStatusCache();
