import { requestAbort } from "./api/requestAbort.ts";

declare global {
  var __commonroomShell: { version: string; paths: string[] } | undefined;
}

/** Cache only build output. API responses and writes never enter the app shell. */
export function offlineShell(
  scope: string,
  storage: CacheStorage,
  observe?: (hit: boolean, waitUntil: (work: Promise<void>) => void) => void,
) {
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
  const required = [...assets].filter((url) => !deferred.has(url));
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
    async ready() {
      if (!manifest) return true;
      const index = await installedIndex();
      index?.body?.cancel().catch(() => {});
      return Boolean(index);
    },
    async activate(protectedBuilds?: ReadonlySet<string>) {
      if (!manifest) return;
      const caches = await installedCaches();
      const current = caches.indexOf(cacheName);
      if (current < 0 || !protectedBuilds) return;
      const previous = caches.slice(0, current);
      // The preceding build can still be running in an existing tab.
      await Promise.all(
        previous
          .slice(0, -1)
          .filter((key) => !protectedBuilds.has(key.slice(prefix.length)))
          .map((key) => storage.delete(key)),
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
    const installed = await installedIndex();
    if (installed) {
      installed.body?.cancel().catch(() => {});
      return;
    }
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
      const html = await index.text();
      // An older worker can regain connectivity after a newer UI is deployed.
      if (
        !html.includes(
          `<meta name="commonroom-build" content="${manifest.version}">`,
        )
      )
        return;
      const cache = await storage.open(cacheName);
      await cache.addAll(required.map(request));
      const headers = new Headers(index.headers);
      headers.delete("Content-Length");
      headers.delete("Content-Encoding");
      await cache.put(
        scope,
        new Response(
          html.replace(
            "</head>",
            '<meta name="commonroom-cached-start" content="1"></head>',
          ),
          { headers },
        ),
      );
    } finally {
      deadline.dispose();
    }
  }

  async function installedIndex() {
    const index = await storage.match(scope, { cacheName });
    if (!index) return undefined;
    const cache = await storage.open(cacheName);
    const keys = new Set((await cache.keys()).map(({ url }) => url));
    if (required.every((url) => keys.has(url))) return index;
    index.body?.cancel().catch(() => {});
    return undefined;
  }

  async function cached(url: string, includeCurrent = true) {
    const current = includeCurrent
      ? await storage.match(url, { cacheName })
      : undefined;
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
    // A warm navigation needs only device storage. Check completeness in
    // case some of the cached responses were removed after installation.
    const installed = await installedIndex().catch(() => undefined);
    observe?.(Boolean(installed), waitUntil);
    if (installed) return installed;

    const saved = await cached(scope, false).catch(() => undefined);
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
      if (request.signal.aborted) throw error;
      if (!saved)
        return new Response(
          '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CommonRoom offline</title><h1>CommonRoom is unavailable</h1><p>Connect to the internet to open CommonRoom.</p><a href="">Retry</a></html>',
          {
            status: 503,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
    } finally {
      deadline?.dispose();
    }
    return saved;
  }

  async function asset(request: Request, url: URL) {
    try {
      const saved = await cached(url.href);
      if (saved) return saved;
      if (url.pathname === frame && url.search) {
        // Builds before the versioned precache used a queryless fallback.
        try {
          const response = await fetch(request);
          if (response.ok) return response;
          response.body?.cancel().catch(() => {});
        } catch {
          // A cached frame still supports the offline reader.
        }
        url.search = "";
        const legacy = await cached(url.href);
        if (legacy) return legacy;
      }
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
