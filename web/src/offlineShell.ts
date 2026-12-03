import { requestAbort } from "./api/requestAbort.ts";

declare global {
  var __commonroomShell: { version: string; paths: string[] } | undefined;
}

/** Cache only build output. API responses and writes never enter the app shell. */
export function offlineShell(scope: string, storage: CacheStorage) {
  const manifest = globalThis.__commonroomShell;
  const prefix = `commonroom-shell:${scope}:`;
  const cacheName = `${prefix}${manifest?.version}`;
  const root = new URL(scope);
  const assetPrefix = new URL("assets/", root).href;
  const frame = new URL("markdown-frame.html", root).pathname;
  const assets = new Set(
    manifest?.paths.map((path) => new URL(path, scope).href),
  );
  const installedCaches = async () =>
    (await storage.keys()).filter((key) => key.startsWith(prefix));
  // Chromium and WebKit use different large emoji fonts. Cache only the face
  // this installation actually requests.
  const deferred = new Set(
    [...assets].filter((url) => /\/NotoColorEmoji-[^/]+\.woff2$/u.test(url)),
  );
  let installing: Promise<void> | undefined;
  function install() {
    if (!manifest) return Promise.resolve();
    installing ??= precache().finally(() => {
      installing = undefined;
    });
    return installing;
  }

  return {
    install,
    async activate() {
      if (!manifest) return;
      const caches = await installedCaches();
      const current = caches.indexOf(cacheName);
      if (current < 0 || !(await storage.match(scope, { cacheName }))) return;
      const previous = caches.slice(0, current);
      // The preceding build can still be running in an existing tab.
      await Promise.all(
        previous.slice(0, -1).map((key) => storage.delete(key)),
      );
    },
    respond(
      request: Request,
      waitUntil: (work: Promise<void>) => void,
    ): Promise<Response> | undefined {
      if (!manifest || request.method !== "GET") return;
      const url = new URL(request.url);
      if (
        request.mode === "navigate" &&
        url.origin === root.origin &&
        (url.pathname === root.pathname ||
          url.pathname === `${root.pathname}index.html`)
      )
        return navigate(request, waitUntil);
      if (
        assets.has(url.href) ||
        url.href.startsWith(assetPrefix) ||
        (url.origin === root.origin && url.pathname === frame) ||
        (url.origin === root.origin &&
          url.pathname.startsWith(root.pathname) &&
          /^appearance-[a-f0-9]+\.js$/u.test(
            url.pathname.slice(root.pathname.length),
          ))
      )
        return asset(request, url);
      return undefined;
    },
  };

  async function precache() {
    if (await storage.match(scope, { cacheName })) return;
    const deadline = requestAbort(10_000);
    const request = (url: string) =>
      new Request(url, {
        cache: "reload",
        credentials: "omit",
        signal: deadline.signal,
      });
    try {
      const index = await fetch(request(scope));
      if (!index.ok || !manifest) return;
      const html = await index.clone().text();
      // An older worker can regain connectivity after a newer UI is deployed.
      if (
        !html.includes(
          `<meta name="commonroom-build" content="${manifest.version}">`,
        )
      )
        return;
      const cache = await storage.open(cacheName);
      await cache.addAll(
        [...assets].filter((url) => !deferred.has(url)).map(request),
      );
      await cache.put(scope, index);
    } finally {
      deadline.dispose();
    }
  }

  async function cached(url: string) {
    const current = await storage.match(url, { cacheName });
    if (current) return current;
    for (const previous of (await installedCaches()).reverse()) {
      if (previous === cacheName) continue;
      const saved = await storage.match(url, { cacheName: previous });
      if (saved) return saved;
    }
    return undefined;
  }

  async function navigate(
    request: Request,
    waitUntil: (work: Promise<void>) => void,
  ) {
    const saved = await cached(scope).catch(() => undefined);
    const deadline = saved ? requestAbort(4000, request.signal) : undefined;
    try {
      const response = deadline
        ? await fetch(request, { signal: deadline.signal })
        : await fetch(request);
      if (response.ok && !response.redirected)
        waitUntil(install().catch(() => {}));
      if (!saved || response.status < 500) {
        saved?.body?.cancel().catch(() => {});
        return response;
      }
      response.body?.cancel().catch(() => {});
    } catch (error) {
      if (!saved || request.signal.aborted) throw error;
    } finally {
      deadline?.dispose();
    }
    return saved;
  }

  async function asset(request: Request, url: URL) {
    try {
      if (url.pathname === frame && url.search) {
        // The frame URL contains a content version. Prefer that exact version.
        try {
          const response = await fetch(request);
          if (response.ok) return response;
          response.body?.cancel().catch(() => {});
        } catch {
          // A cached frame still supports the offline reader.
        }
        url.search = "";
      }
      const saved = await cached(url.href);
      if (saved) return saved;
    } catch {
      // Online loads still work if storage is unavailable.
    }
    const response = await fetch(request);
    if (response.ok && deferred.has(url.href))
      await storage
        .open(cacheName)
        .then((cache) => cache.put(url.href, response.clone()))
        .catch(() => {});
    return response;
  }
}
