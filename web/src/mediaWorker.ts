import {
  durationBucket,
  maxMetricCount,
  mediaBucketCounts,
  mediaMetrics,
  metric,
  type MediaMetric,
} from "./api/clientMetricSchema.ts";
import {
  deviceMediaPolicy,
  MediaCache,
} from "./features/conversation/mediaCache.ts";
import { mediaFileUrl, mediaRequestUrl } from "./api/mediaFile.ts";
import { inlinePdf } from "./api/pdfPreview.ts";
import { offlineShell } from "./offlineShell.ts";
import {
  appBuildPin,
  cacheActivity,
  deviceStorage,
  forgetOfflineMedia,
  savePushOutcome,
  pushMediaServer,
} from "./api/offlineAccount.ts";
import {
  isPushPayload,
  notificationTagPrefix,
} from "./features/preferences/pushPayload.ts";
import { pushImage } from "./features/preferences/pushImage.ts";
import { periodicTag, retryTag, syncOnWake } from "./backgroundSync.ts";
// Keep the worker isolated from Window globals and application bootstrap.
interface Lifetime {
  waitUntil(work: Promise<unknown>): void;
}
interface MediaFetch extends Lifetime {
  request: Request;
  clientId: string;
  respondWith(response: Promise<Response>): void;
}
interface MediaClient {
  id: string;
  postMessage(data: unknown): void;
}
interface MediaMessage extends Lifetime {
  data: unknown;
  ports: readonly MessagePort[];
  source: MediaClient | null;
}
interface ChatWindow extends MediaClient {
  url: string;
  navigate(url: string): Promise<ChatWindow | null>;
  focus(): Promise<ChatWindow>;
}
declare const self: {
  registration: Pick<
    ServiceWorkerRegistration,
    "scope" | "showNotification" | "active"
  >;
  clients: {
    claim(): Promise<void>;
    matchAll(options: {
      type: "window";
      includeUncontrolled?: boolean;
    }): Promise<ChatWindow[]>;
    openWindow(url: string): Promise<ChatWindow | null>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(
    type: "install" | "activate",
    listener: (event: Lifetime) => void,
  ): void;
  addEventListener(type: "fetch", listener: (event: MediaFetch) => void): void;
  addEventListener(
    type: "message",
    listener: (event: MediaMessage) => void,
  ): void;
  addEventListener(
    type: "push",
    listener: (event: Lifetime & { data: { json(): unknown } | null }) => void,
  ): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: Lifetime & { notification: Notification }) => void,
  ): void;
  addEventListener(
    type: "periodicsync" | "sync",
    listener: (event: Lifetime & { tag: string }) => void,
  ): void;
};
self.addEventListener("push", (event) => {
  let data: unknown;
  try {
    data = event.data?.json();
  } catch {
    // A malformed payload can still produce a generic notification.
  }
  const payload = isPushPayload(data) ? data : undefined;
  const metricsSession =
    payload &&
    "metrics_session" in payload &&
    typeof payload.metrics_session === "string" &&
    /^[a-f0-9]{64}$/u.test(payload.metrics_session)
      ? payload.metrics_session
      : undefined;
  const session =
    payload &&
    "sync_session" in payload &&
    typeof payload.sync_session === "string" &&
    /^[a-f0-9]{64}$/u.test(payload.sync_session)
      ? payload.sync_session
      : undefined;
  const notification = (async () => {
    const title = payload?.title || "CommonRoom";
    const options = {
      body: payload?.body || "New message",
      tag: notificationTagPrefix + (payload?.id ?? ""),
      ...(payload && { data: { id: payload.id, view: payload.view } }),
    };
    if (
      payload &&
      session &&
      "media_id" in payload &&
      typeof Notification !== "undefined" &&
      "image" in Notification.prototype
    ) {
      const image = await pushImage(
        payload.media_id,
        async () => {
          const server = await pushMediaServer(installScope, session);
          if (server) await refreshMediaPolicy();
          return server;
        },
        media,
        (work) => event.waitUntil(work),
      );
      if (image) {
        try {
          const richOptions = { ...options, image };
          return await self.registration.showNotification(title, richOptions);
        } catch {
          // A platform can reject the image while accepting plain text.
        }
      }
    }
    return self.registration.showNotification(title, options);
  })();
  event.waitUntil(notification);
  if (payload && session) {
    event.waitUntil(
      runBackground({
        session,
        view: payload.view,
      }).catch(() => {}),
    );
  }
  if (metricsSession) {
    const record = (outcome: "accepted" | "failed") =>
      savePushOutcome(self.registration.scope, metricsSession, outcome);
    event.waitUntil(
      notification.then(
        () => record("accepted"),
        () => record("failed"),
      ),
    );
  }
});

async function runBackground(source?: Parameters<typeof syncOnWake>[1]) {
  const ended = await syncOnWake(
    self.registration.scope,
    source,
    async (server, session) => {
      await refreshMediaPolicy();
      if ((await pushMediaServer(installScope, session)) === server)
        await media.resumePending(server);
    },
  );
  if (ended) {
    const windows = await self.clients.matchAll({ type: "window" });
    for (const client of windows) client.postMessage(ended);
  }
}

self.addEventListener("periodicsync", (event) => {
  if (event.tag === periodicTag)
    event.waitUntil(runBackground().catch(() => {}));
});

self.addEventListener("sync", (event) => {
  if (event.tag === retryTag) event.waitUntil(runBackground("reconnect"));
});

self.addEventListener("notificationclick", (event) => {
  if (!event.notification.tag.startsWith(notificationTagPrefix)) return;
  event.notification.close();
  const data: unknown = event.notification.data;
  const target = new URL(self.registration.scope);
  if (isPushPayload(data))
    target.hash = new URLSearchParams({ room: data.view }).toString();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window" });
      for (const client of windows) {
        const current = new URL(client.url);
        if (current.pathname !== target.pathname) continue;
        if (current.href === target.href) {
          // eslint-disable-next-line no-restricted-syntax -- This focuses a browser window.
          await client.focus();
          return;
        }
        const navigated = await client.navigate(target.href).catch(() => null);
        if (navigated) {
          // eslint-disable-next-line no-restricted-syntax -- This focuses a browser window.
          await navigated.focus();
          return;
        }
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});

const media = new MediaCache(caches, undefined, self.registration.scope);
const installScope = self.registration.scope;
let nextPolicyCheck = 0;
let mediaPolicy = Promise.resolve();

function refreshMediaPolicy(force = false) {
  if (force || Date.now() >= nextPolicyCheck) {
    nextPolicyCheck = Date.now() + 10 * 60_000;
    mediaPolicy = mediaPolicy
      .then(async () => {
        media.configure(
          await deviceMediaPolicy(await deviceStorage(installScope)),
        );
      })
      .catch(() => {});
  }
  return mediaPolicy;
}
const metricClients = new Map<
  string,
  {
    base: string;
    epoch: number;
    counts: number[][];
    totals: number[];
    dirty: boolean;
    observe: (metric: MediaMetric, started?: number) => void;
  }
>();

function metricMessage(
  event: MediaMessage,
  data: object & { kind: unknown },
): boolean {
  if (
    typeof data.kind !== "string" ||
    !data.kind.startsWith("commonroom-metrics:")
  )
    return false;
  const client = event.source;
  if (!client?.id || !("epoch" in data) || typeof data.epoch !== "number")
    return true;
  const current = metricClients.get(client.id);
  if (data.kind === "commonroom-metrics:stop") {
    if (current?.epoch === data.epoch) metricClients.delete(client.id);
    return true;
  }
  if (
    !("base" in data) ||
    typeof data.base !== "string" ||
    data.base.length > 1024
  )
    return true;
  if (data.kind === "commonroom-metrics:start") {
    if (current?.epoch === data.epoch && current.base === data.base)
      return true;
    if (metricClients.size >= 64) {
      const oldest = metricClients.keys().next().value;
      if (oldest !== undefined) metricClients.delete(oldest);
    }
    const epoch = data.epoch;
    const counts = mediaBucketCounts.map((length) =>
      Array<number>(length).fill(0),
    );
    const totals = mediaMetrics.map(() => 0);
    const entry = {
      base: data.base,
      epoch,
      counts,
      totals,
      dirty: false,
      observe(metric: MediaMetric, started?: number) {
        if (metricClients.get(client.id) !== entry) return;
        const index = mediaMetrics.indexOf(metric);
        const count = totals[index] ?? 0;
        const row = counts[index];
        if (!row || count >= maxMetricCount) return;
        totals[index] = count + 1;
        const bucket =
          started === undefined
            ? 0
            : durationBucket(performance.now() - started);
        row[bucket] = (row[bucket] ?? 0) + 1;
        if (!entry.dirty) {
          entry.dirty = true;
          try {
            client.postMessage(`commonroom-metrics:dirty:${epoch}`);
          } catch {
            metricClients.delete(client.id);
          }
        }
      },
    };
    metricClients.set(client.id, entry);
  } else if (data.kind === "commonroom-metrics:read") {
    const port = event.ports[0];
    if (!port) return true;
    if (current?.epoch === data.epoch && current.base === data.base) {
      port.postMessage(current.counts);
      for (const row of current.counts) row.fill(0);
      current.totals.fill(0);
      current.dirty = false;
    } else {
      port.postMessage(null);
    }
    port.close();
  }
  return true;
}
self.addEventListener("message", (event) => {
  const data = event.data;
  if (data === "commonroom-app:build") {
    const port = event.ports[0];
    event.waitUntil(
      shell.ready().then((ready) => {
        port?.postMessage(
          ready ? globalThis.__commonroomShell?.version : undefined,
        );
        port?.close();
      }),
    );
    return;
  }
  if (data && typeof data === "object" && "kind" in data) {
    if (
      data.kind === "commonroom-app:client" &&
      event.source &&
      "build" in data &&
      typeof data.build === "string" &&
      /^[a-f0-9]{20}$/u.test(data.build)
    ) {
      event.waitUntil(
        appBuildPin(installScope, {
          client: event.source.id,
          build: data.build,
        }),
      );
      return;
    }
    if (data.kind === "commonroom-storage:changed") {
      event.waitUntil(
        refreshMediaPolicy(true)
          .then(() => media.trimToBudget())
          .catch(() => {}),
      );
      return;
    }
    if (metricMessage(event, data)) return;
    if (data.kind === "commonroom-media:clear") {
      const ids =
        "ids" in data &&
        Array.isArray(data.ids) &&
        data.ids.every((id: unknown) => typeof id === "string")
          ? data.ids
          : undefined;
      media.invalidate(ids);
      const port = event.ports[0];
      const cleared = ids
        ? forgetOfflineMedia(self.registration.scope, ids)
        : Promise.resolve();
      event.waitUntil(
        cleared
          .then(() => port?.postMessage({ ok: true }))
          .finally(() => port?.close()),
      );
      return;
    }
    if (
      data.kind === "commonroom-media:resolve" &&
      "href" in data &&
      typeof data.href === "string" &&
      mediaFileUrl(data.href)
    ) {
      const port = event.ports[0];
      event.waitUntil(
        media
          .resolve(
            data.href,
            "refresh" in data && data.refresh === true,
            "download" in data && data.download === true,
            "link" in data && data.link === true,
          )
          .then(
            (value) => port?.postMessage({ value }),
            (error: unknown) =>
              port?.postMessage({
                error:
                  error instanceof Error
                    ? error.message
                    : "Media resolution failed.",
                status:
                  error &&
                  typeof error === "object" &&
                  "status" in error &&
                  typeof error.status === "number"
                    ? error.status
                    : 503,
              }),
          )
          .finally(() => port?.close()),
      );
      return;
    }
  }
  if (data !== "commonroom-media:claim") return;
  event.waitUntil(shell.install().catch(() => {}));
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      event.ports[0]?.postMessage("commonroom-media:ready");
      event.ports[0]?.close();
    })(),
  );
});
const shell = offlineShell(installScope, caches, (hit, keepAlive) => {
  keepAlive(
    cacheActivity(installScope, hit ? "shellHits" : "shellMisses").then(
      () => {},
    ),
  );
});
self.addEventListener("install", (event) =>
  event.waitUntil(
    (async () => {
      try {
        await shell.install();
        if (!(await shell.ready())) throw new Error("App build is incomplete.");
      } catch (error) {
        // A first visit can still use the worker for media and retry caching
        // the shell later. Keep the existing worker if an upgrade fails.
        if (self.registration.active) throw error;
        return;
      }
      // Take over future navigations once the complete build is on disk.
      // Live documents retain their versioned assets and reload on their own.
      if (self.registration.active && globalThis.__commonroomShell)
        await self.skipWaiting();
    })(),
  ),
);
self.addEventListener("activate", (event) =>
  event.waitUntil(
    (async () => {
      try {
        const clients = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        const protectedBuilds = await appBuildPin(installScope, {
          liveClients: new Set(clients.map(({ id }) => id)),
        });
        await shell.activate(protectedBuilds);
      } finally {
        await self.clients.claim();
      }
    })().catch(() => {}),
  ),
);
let initialTrim: Promise<void> | undefined;
self.addEventListener("fetch", (event) => {
  const url = mediaRequestUrl(event.request, self.registration.scope);
  if (url) {
    const metrics = metricClients.get(event.clientId);
    // A streamed range can finish after respondWith has settled.
    let responding = true;
    const activity = (
      kind: "mediaHits" | "mediaMisses" | "mediaAuthRefreshes",
    ) => {
      const work = cacheActivity(installScope, kind);
      if (responding) event.waitUntil(work);
      else void work.catch(() => {});
    };
    const pdf = url.searchParams.get("preview") === "pdf";
    if (pdf) url.search = "";
    const response = (async () => {
      await refreshMediaPolicy();
      return media.respond(
        pdf
          ? new Request(url, { signal: event.request.signal })
          : event.request,
        url,
        (work) => event.waitUntil(work),
        true,
        (observed, started) => {
          if (metrics && metrics.base === mediaFileUrl(url.href)?.base)
            metrics.observe(observed, started);
          if (observed === metric.mediaBytesReused) activity("mediaHits");
          else if (observed === metric.mediaBytesFetched)
            activity("mediaMisses");
          else if (observed === metric.mediaLeaseResolved)
            activity("mediaAuthRefreshes");
        },
      );
    })().finally(() => {
      responding = false;
    });
    event.respondWith(pdf ? response.then(inlinePdf) : response);
  } else {
    const response = shell.respond(event.request, (work) =>
      event.waitUntil(work),
    );
    if (response) {
      event.respondWith(response);
      if (event.request.mode === "navigate") {
        initialTrim ??= refreshMediaPolicy()
          .then(() => media.trimToBudget())
          .catch(() => {
            initialTrim = undefined;
          });
        event.waitUntil(initialTrim);
      }
    }
  }
});
