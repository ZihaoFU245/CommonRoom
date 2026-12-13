import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { build, createServer, preview } from "vite";
import WebSocket from "ws";
import {
  startRemoteServer,
  runRemoteServer,
} from "./remote-server-browser.mjs";

// Use an installed browser and an isolated profile; no backend or account data.
const root = fileURLToPath(new URL("../", import.meta.url));
const mobile = process.argv.includes("--mobile");
const args = process.argv.slice(2).filter((arg) => arg !== "--mobile");
const remote = args[0] === "--remote-server";
const pushWorker = args[0] === "--push-worker";
const pushImages = pushWorker && !args.includes("--text-only");
const pushProbe = pushWorker || args[0] === "--push-settings";
const offlinePwa = args.includes("--offline-pwa");
const olderServer = args.includes("--older-server");
const plainHttp = remote && args[1] === "http";
const candidates = process.env.CHROME_BIN
  ? [process.env.CHROME_BIN]
  : [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ];
let executable;
for (const candidate of candidates) {
  try {
    await access(candidate);
    executable = candidate;
    break;
  } catch {
    /* Try the next installation. */
  }
}
if (!executable)
  throw new Error(
    "Install Chrome/Chromium or set CHROME_BIN to its executable.",
  );
const profile = await mkdtemp(join(tmpdir(), "chatroom-web-browser-"));
let server, browser, socket, fixture;
let publishUpdate;
const events = [];
const pushSyncRequests = [];
const pushMediaId = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";
const pushPath = `/push-chat/api/media/${pushMediaId}/file`;
const pushPng = Buffer.concat([
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
  Buffer.alloc(256 * 1024),
]);
let pushBytes = 0;
const pending = new Map();
let serial = 0;
try {
  const built = remote && process.argv.includes("--built");
  if (built) {
    const outDir = join(profile, "dist");
    await build({
      root,
      configFile: resolve(root, "vite.config.ts"),
      logLevel: "error",
      ...(plainHttp ? { mode: "development" } : {}),
      build: { outDir },
    });
    const serving = await preview({
      root,
      configFile: resolve(root, "vite.config.ts"),
      build: { outDir },
      preview: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        allowedHosts: ["ui.test"],
      },
    });
    server = {
      httpServer: serving.httpServer,
      close: () =>
        new Promise((resolveClose) => serving.httpServer.close(resolveClose)),
    };
    if (offlinePwa) {
      publishUpdate = async ({ deferHtml = false } = {}) => {
        const manifest = join(outDir, "commonroom-build.json");
        const { build: old } = JSON.parse(await readFile(manifest, "utf8"));
        const next = `${old[0] === "f" ? "e" : "f"}${old.slice(1)}`;
        async function replaceBuild(name) {
          const path = join(outDir, name);
          await writeFile(
            path,
            (await readFile(path, "utf8")).replaceAll(old, next),
          );
        }
        if (!deferHtml) await replaceBuild("index.html");
        await replaceBuild("media-cache.js");
        await writeFile(manifest, JSON.stringify({ build: next }));
        return { build: next, publishHtml: () => replaceBuild("index.html") };
      };
    }
  } else {
    server = await createServer({
      root,
      configFile: resolve(root, "vite.config.ts"),
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        ...(remote ? { allowedHosts: ["ui.test"], hmr: false } : {}),
      },
      logLevel: "error",
      ...(pushProbe
        ? {
            plugins: [
              {
                name: "push-probe",
                configureServer(probeServer) {
                  probeServer.middlewares.use((request, response, next) => {
                    if (request.url === "/push-chat/api/media/resolve") {
                      request.resume();
                      response.setHeader("Content-Type", "application/json");
                      response.end(
                        JSON.stringify({
                          items: [
                            {
                              kind: "media",
                              id: pushMediaId,
                              status: 200,
                              lease_seconds: 900,
                              info: {
                                media_id: pushMediaId,
                                path: pushPath,
                                size: pushPng.length,
                                content_type: "image/png",
                                filename: "sticker.png",
                                expires: null,
                                expired: false,
                              },
                              link: {
                                url: `http://${request.headers.host}${pushPath}`,
                                expires_in: 60,
                              },
                            },
                          ],
                        }),
                      );
                      return;
                    }
                    if (request.url === pushPath) {
                      const match = /^bytes=(\d+)-(\d+)$/u.exec(
                        request.headers.range ?? "",
                      );
                      if (!match) {
                        response.writeHead(416).end();
                        return;
                      }
                      const start = Number(match[1]);
                      const end = Number(match[2]);
                      const bytes = pushPng.subarray(start, end + 1);
                      pushBytes += bytes.length;
                      response
                        .writeHead(206, {
                          "Content-Type": "image/png",
                          "Cache-Control": "no-store",
                          "Content-Range": `bytes ${start}-${end}/${pushPng.length}`,
                        })
                        .end(bytes);
                      return;
                    }
                    if (
                      request.method === "POST" &&
                      request.url === "/push-chat/api/sync"
                    ) {
                      request.setEncoding("utf8");
                      let body = "";
                      request.on("data", (chunk) => (body += chunk));
                      request.on("end", () => {
                        try {
                          pushSyncRequests.push(JSON.parse(body));
                          response.writeHead(204).end();
                        } catch {
                          response.writeHead(400).end();
                        }
                      });
                      return;
                    }
                    if (request.url === "/push-controls/") {
                      response.setHeader("Content-Type", "text/html");
                      response.end(
                        '<!doctype html><title>Web Push settings test</title><main id="controls"></main><script type="module" src="/scripts/regressions/push-settings.mjs"></script>',
                      );
                      return;
                    }
                    if (!["/push-probe", "/push-chat/"].includes(request.url))
                      return next();
                    response.setHeader("Content-Type", "text/html");
                    response.end("<!doctype html><title>Web Push test</title>");
                  });
                },
              },
            ],
          }
        : {}),
    });
    await server.listen();
  }
  const address = server.httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("Missing Vite test listener.");
  if (remote)
    fixture = await startRemoteServer(
      root,
      address.port,
      args[1] === "*",
      plainHttp || args[1] === "same-origin",
      plainHttp,
      offlinePwa,
      olderServer,
    );
  browser = spawn(
    executable,
    [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      // Disabling background networking also blocks CDP push delivery.
      ...(pushWorker
        ? [
            "--disable-features=NativeNotifications",
            ...(pushWorker
              ? [
                  pushImages
                    ? "--enable-blink-features=NotificationContentImage"
                    : "--disable-blink-features=NotificationContentImage",
                ]
              : []),
          ]
        : ["--disable-background-networking"]),
      ...(remote
        ? [
            // Broad certificate-error overrides disable preflight caching.
            // Trust only this fixture's generated key in the isolated profile.
            `--ignore-certificate-errors-spki-list=${fixture.certificateSpki}`,
            "--no-proxy-server",
            "--host-resolver-rules=MAP ui.test 127.0.0.1, MAP api.test 127.0.0.1, MAP store.test 127.0.0.1",
            "--disable-features=ThirdPartyCookiePhaseout,TrackingProtection3pcd",
          ]
        : []),
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    let log = "";
    const timer = setTimeout(
      () => reject(new Error(`Chrome startup timed out: ${log}`)),
      15000,
    );
    browser.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    browser.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited (${code}): ${log}`));
    });
    browser.stderr.on("data", (chunk) => {
      log = (log + chunk).slice(-8000);
      const match = /DevTools listening on (ws:\/\/\S+)/u.exec(log);
      if (match) {
        clearTimeout(timer);
        resolveEndpoint(match[1]);
      }
    });
  });
  socket = new WebSocket(endpoint);
  await once(socket, "open");
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message.method) events.push(message);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result);
  });
  function command(method, params = {}, sessionId) {
    return new Promise((resolveCommand, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15000);
      pending.set(id, { resolve: resolveCommand, reject, timer });
      socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
    });
  }
  const url =
    fixture?.url ??
    (pushProbe
      ? `http://127.0.0.1:${address.port}/push-probe`
      : `http://127.0.0.1:${address.port}/scripts/regressions/index.html${args[0] ? `?${new URLSearchParams({ test: args[0] })}` : ""}`);
  const { targetId } = await command("Target.createTarget", {
    url: mobile || remote ? "about:blank" : url,
  });
  const { sessionId } = await command("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  await command(
    "Emulation.setDeviceMetricsOverride",
    {
      width: mobile ? 390 : 1280,
      height: mobile ? 844 : 900,
      deviceScaleFactor: 1,
      mobile,
    },
    sessionId,
  );
  if (mobile) {
    await command(
      "Emulation.setTouchEmulationEnabled",
      { enabled: true },
      sessionId,
    );
  }
  if (remote) {
    await command("Page.enable", {}, sessionId);
    await command(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `
        Math.random = () => ${fixture.plainHttp ? 0.999 : 0.2};
        window.clientMetricBatches = [];
        const fetchForTest = window.fetch;
        window.fetch = function(request, options) {
          if (typeof options?.body === "string" && String(request).endsWith("/api/drop")) {
            const batch = JSON.parse(options.body);
            if (batch.v === 2) window.clientMetricBatches.push(batch);
          }
          return fetchForTest.call(this, request, options);
        };
      `,
      },
      sessionId,
    );
  }
  if (mobile || remote) await command("Page.navigate", { url }, sessionId);
  await command("Page.bringToFront", {}, sessionId);
  if (pushProbe) {
    const origin = new URL(url).origin;
    const scope = new URL("/push-chat/", url).href;
    await command("Browser.setPermission", {
      origin,
      permission: { name: "notifications" },
      setting: "granted",
    });
    await command("ServiceWorker.enable", {}, sessionId);
    await command(
      "BackgroundService.startObserving",
      { service: "notifications" },
      sessionId,
    );
    await command(
      "BackgroundService.startObserving",
      { service: "pushMessaging" },
      sessionId,
    );
    for (const service of ["notifications", "pushMessaging"])
      await command(
        "BackgroundService.setRecording",
        { service, shouldRecord: true },
        sessionId,
      );
    async function evaluate(expression, targetSession = sessionId) {
      const result = await command(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        targetSession,
      );
      assert.equal(result.exceptionDetails, undefined);
      return result.result.value;
    }
    const registrations = () =>
      events
        .filter(
          ({ method }) => method === "ServiceWorker.workerRegistrationUpdated",
        )
        .flatMap(({ params }) => params.registrations);
    const active = () => {
      const registration = registrations().find(
        ({ scopeURL }) => scopeURL === scope,
      );
      return events
        .filter(({ method }) => method === "ServiceWorker.workerVersionUpdated")
        .flatMap(({ params }) => params.versions)
        .find(
          ({ registrationId, status }) =>
            registrationId === registration?.registrationId &&
            status === "activated",
        );
    };
    async function waitFor(check, label = "push fixture state") {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const result = await check();
        if (result) return result;
        await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      }
      const diagnostics = events.filter(
        ({ method, params }) =>
          method === "Runtime.exceptionThrown" ||
          method.startsWith("BackgroundService.") ||
          (method.startsWith("ServiceWorker.") &&
            JSON.stringify(params).includes(origin)),
      );
      const page = await evaluate("document.body.innerText");
      throw new Error(
        `Timed out waiting for ${label}: ${page}\n${JSON.stringify(diagnostics)}`,
      );
    }
    if (pushWorker) {
      await waitFor(
        () =>
          evaluate(
            `location.origin === ${JSON.stringify(origin)} && Boolean(navigator.serviceWorker)`,
          ).catch(() => false),
        "push probe navigation",
      );
      await evaluate(
        "navigator.serviceWorker.register('/media-cache.js', { type: 'module', scope: '/push-chat/' })",
      );
      const { registrationId } = await waitFor(active, "worker activation");
      await waitFor(() => evaluate("Notification.permission === 'granted'"));
      await waitFor(() =>
        evaluate(
          "navigator.serviceWorker.getRegistration('/push-chat/').then(r => r?.active?.state === 'activated')",
        ),
      );
      const chat = await command("Target.createTarget", { url: scope });
      const { sessionId: chatSession } = await command(
        "Target.attachToTarget",
        {
          targetId: chat.targetId,
          flatten: true,
        },
      );
      const metricsSession = "a".repeat(64);
      const chatIsOpen = async () =>
        (await command("Target.getTargets")).targetInfos.some(
          ({ targetId, url }) => targetId === chat.targetId && url === scope,
        );
      await waitFor(chatIsOpen);
      const chatReady = (targetSession) =>
        evaluate(
          `location.href === ${JSON.stringify(scope)} && Boolean(globalThis.indexedDB)`,
          targetSession,
        ).catch(() => false);
      await waitFor(() => chatReady(chatSession), "recipient page navigation");
      await evaluate(
        `
        import("/src/api/offlineAccount.ts").then(({ beginOfflineAccount }) =>
          beginOfflineAccount(${JSON.stringify(scope)},
            { kind:"snapshot",username:"bob", admin:false, groups:[],permissions:[],commands:[],private_access:{},private_permissions:[],private_commands:[],users:[],online:[],rooms:[],direct:[],private_peers:[],available_rooms:[],unread:{},account_access: { id: "bob",permissions:[],commands:[] }, policy_revision: 0, resume: "9d665057-8858-42c6-87f2-4cabc414edff" },
            Date.now() + 60000, ${JSON.stringify(metricsSession)})
        )
      `,
        chatSession,
      );
      await command("Target.closeTarget", { targetId: chat.targetId });
      await waitFor(async () => !(await chatIsOpen()));
      await command("Page.bringToFront", {}, sessionId);
      await command(
        "ServiceWorker.startWorker",
        { scopeURL: scope },
        sessionId,
      );
      const completedPush = (start) =>
        waitFor(
          () =>
            events
              .slice(start)
              .some(
                ({ method, params }) =>
                  method ===
                    "BackgroundService.backgroundServiceEventReceived" &&
                  params.backgroundServiceEvent.eventName ===
                    "Push event completed" &&
                  params.backgroundServiceEvent.serviceWorkerRegistrationId ===
                    registrationId,
              ),
          "push event completion",
        );
      const firstPush = events.length;
      await command(
        "ServiceWorker.deliverPushMessage",
        {
          origin,
          registrationId,
          data: JSON.stringify({
            id: "closed-tab",
            media_id: pushMediaId,
            view: "@direct:bob",
            title: "bob",
            body: "Hello from the closed-tab test!",
            metrics_session: metricsSession,
            sync_session: metricsSession,
          }),
        },
        sessionId,
      );
      const notification = await waitFor(
        () =>
          events
            .filter(
              ({ method }) =>
                method === "BackgroundService.backgroundServiceEventReceived",
            )
            .map(({ params }) => params.backgroundServiceEvent)
            .find(
              ({ eventName, instanceId }) =>
                eventName === "Notification displayed" &&
                instanceId === "commonroom-push:closed-tab",
            ),
        "closed-tab notification displayed",
      );
      const notificationFields = Object.fromEntries(
        notification.eventMetadata.map(({ key, value }) => [key, value]),
      );
      assert.equal(notificationFields.Title, "bob");
      assert.equal(notificationFields.Body, "Hello from the closed-tab test!");
      await completedPush(firstPush);
      assert.equal(
        pushBytes,
        pushImages ? pushPng.length : 0,
        "only image-capable workers fetch the sticker",
      );
      assert.equal(pushSyncRequests.length, 0, "push sync is off by default");
      const reopened = await command("Target.createTarget", { url: scope });
      try {
        const { sessionId: reopenedSession } = await command(
          "Target.attachToTarget",
          { targetId: reopened.targetId, flatten: true },
        );
        await waitFor(
          () => chatReady(reopenedSession),
          "reopened recipient page navigation",
        );
        if (pushImages) {
          assert.equal(
            await evaluate(
              `navigator.serviceWorker.ready.then(async registration => {
          const [notice] = await registration.getNotifications({tag: "commonroom-push:closed-tab"});
          return notice?.image?.startsWith("data:image/png;base64,");
        })`,
              reopenedSession,
            ),
            true,
            "notification contains a raster preview",
          );
          assert.equal(
            await evaluate(
              `fetch(${JSON.stringify(pushPath)}).then(async response => (await response.blob()).size)`,
              reopenedSession,
            ),
            pushPng.length,
          );
          assert.equal(
            pushBytes,
            pushPng.length,
            "reopened chat uses the push cache",
          );
        } else {
          assert.equal(
            await evaluate(
              `fetch(${JSON.stringify(pushPath)}, {headers:{Range:"bytes=0-262143"}}).then(async response => (await response.blob()).size)`,
              reopenedSession,
            ),
            262144,
          );
          assert.equal(pushBytes, 262144);
        }
        const read = (id) =>
          evaluate(
            `
          import("/src/api/offlineAccount.ts").then(({ takePushOutcomes }) =>
            takePushOutcomes(${JSON.stringify(scope)}, ${JSON.stringify(id)})
          )
        `,
            reopenedSession,
          );
        assert.equal(await read("b".repeat(64)), undefined);
        assert.deepEqual(await waitFor(() => read(metricsSession)), {
          accepted: 1,
          failed: 0,
        });
        assert.equal(await read(metricsSession), undefined);
        await evaluate(
          `import("/src/api/offlineAccount.ts").then(({ updateBackgroundPreferences }) =>
            updateBackgroundPreferences(${JSON.stringify(scope)}, { messages: true, push: true }))`,
          reopenedSession,
        );
      } finally {
        await command("Target.closeTarget", { targetId: reopened.targetId });
      }
      const deliverSyncPush = async (id, session) => {
        const start = events.length;
        await command(
          "ServiceWorker.deliverPushMessage",
          {
            origin,
            registrationId,
            data: JSON.stringify({
              id,
              view: "@direct:bob",
              title: "Bob",
              sync_session: session,
              media_id: pushMediaId,
            }),
          },
          sessionId,
        );
        await completedPush(start);
        assert.equal(
          pushBytes,
          pushImages || session === metricsSession ? pushPng.length : 262144,
          "only an authorized sync fills missing bytes",
        );
      };
      await deliverSyncPush("old-account", "b".repeat(64));
      assert.equal(
        pushSyncRequests.length,
        0,
        "a different session cannot wake message sync",
      );
      await deliverSyncPush("sync-enabled", metricsSession);
      await waitFor(
        () => pushSyncRequests.length === 1,
        "opt-in push sync request",
      );
      assert.equal(pushSyncRequests[0].session_id, metricsSession);
      assert.equal(pushSyncRequests[0].view, "@direct:bob");
      console.log(
        "PASS Web Push shows notifications, records outcomes, and only syncs with opt-in for the matching session",
      );
    }
    await command("Runtime.enable", {}, sessionId);
    await command(
      "Page.navigate",
      { url: `${origin}/push-controls/` },
      sessionId,
    );
    const button = (label) =>
      `[...document.querySelectorAll("#controls button")].find(button => button.textContent === "${label}")`;
    await waitFor(() => evaluate(`${button("Retry")}?.disabled === false`));
    assert.equal(
      await evaluate(
        'document.querySelector("#controls .notification-device [role=alert]").textContent',
      ),
      "The notification worker could not register. Cannot register the worker.",
    );
    await click("Retry");
    await waitFor(() => evaluate(`${button("Install")}?.disabled === false`));
    assert.equal(await evaluate(`Boolean(${button("Uninstall")})`), false);
    assert.equal(
      await evaluate(`${button("Install")}.classList.contains("primary")`),
      true,
    );
    assert.equal(
      await evaluate(
        'Boolean(document.querySelector("#controls .notification-device-feedback"))',
      ),
      false,
    );
    async function click(label) {
      const { x, y } = await evaluate(`(() => {
        const rect = ${button(label)}.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      for (const type of ["mousePressed", "mouseReleased"])
        await command(
          "Input.dispatchMouseEvent",
          { type, x, y, button: "left", clickCount: 1 },
          sessionId,
        );
    }
    await click("Install");
    await waitFor(() =>
      evaluate(
        `${button("Install")}?.disabled === false && !!document.querySelector("#controls .notification-device [role=alert]")`,
      ),
    );
    assert.equal(
      await evaluate(
        'document.querySelector("#controls .notification-device [role=alert]").textContent',
      ),
      "Could not save subscription.",
    );
    assert.equal(
      await evaluate(`(() => {
      const error = document.querySelector("#controls .notification-device [role=alert]");
      const description = error.nextElementSibling;
      return description.matches(".account-summary") &&
        parseFloat(getComputedStyle(error).fontSize) < parseFloat(getComputedStyle(description).fontSize) &&
        getComputedStyle(error).color !== getComputedStyle(description).color;
    })()`),
      true,
      "the install error is compact and sits above the section description",
    );
    await evaluate("window.expirePushSettings()");
    await waitFor(() => evaluate(`${button("Install")}?.disabled === false`));
    assert.deepEqual((await evaluate("window.pushSettingsResult()")).requests, [
      "install-1",
    ]);
    await click("Install");
    await waitFor(() => evaluate(`${button("Uninstall")}?.disabled === false`));
    assert.equal(await evaluate(`Boolean(${button("Install")})`), false);
    assert.equal(
      await evaluate(`${button("Uninstall")}.classList.contains("primary")`),
      false,
    );
    assert.equal(
      await evaluate(
        'Boolean(document.querySelector("#controls .notification-device-feedback"))',
      ),
      false,
    );
    await evaluate("window.tryUnrelatedPush()");
    assert.deepEqual((await evaluate("window.pushSettingsResult()")).requests, [
      "install-1",
      "install-1",
    ]);
    await evaluate("window.expirePushSettings()");
    await waitFor(() => evaluate(`${button("Uninstall")}?.disabled === false`));
    await click("Uninstall");
    await waitFor(() => evaluate(`${button("Install")}?.disabled === false`));
    assert.deepEqual(await evaluate("window.pushSettingsResult()"), {
      installed: false,
      subscribed: false,
      requests: ["install-1", "install-1", "install-1", "uninstall"],
      subscribedFromClick: true,
      worker: true,
    });
    console.log(
      "PASS push reattaches only after successful Install for the same account and subscription",
    );
    await evaluate("window.useDeclarativeManager()");
    await waitFor(() => evaluate(`${button("Install")}?.disabled === false`));
    await click("Install");
    await waitFor(() => evaluate(`${button("Uninstall")}?.disabled === false`));
    const declared = await evaluate("window.pushSettingsResult()");
    assert.equal(declared.installed, true);
    assert.equal(declared.subscribedFromClick, true);
    assert.equal(declared.requests.at(-1), "install-2");
    assert.equal(declared.worker, false);
    console.log(
      "PASS declarative enrollment works from a user click without a worker registration",
    );
  } else if (fixture) {
    try {
      await runRemoteServer({
        command,
        sessionId,
        fixture,
        events,
        offlinePwa,
        publishUpdate,
        olderServer,
      });
    } catch (error) {
      const diagnostic = await command(
        "Runtime.evaluate",
        { expression: "document.body.innerText", returnByValue: true },
        sessionId,
      );
      throw new Error(
        `${error.stack}\nBrowser: ${diagnostic.result.value}\nServer: ${fixture.logs}`,
        { cause: error },
      );
    }
  } else {
    await command("Runtime.enable", {}, sessionId);
    const deadline = Date.now() + 130000;
    let result;
    while (Date.now() < deadline) {
      const evaluation = await command(
        "Runtime.evaluate",
        {
          expression: "window.browserTestResults ?? null",
          returnByValue: true,
        },
        sessionId,
      );
      result = evaluation.result.value;
      if (result) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    if (!result) {
      const { result: diagnostic } = await command(
        "Runtime.evaluate",
        {
          expression:
            "({ current: window.currentBrowserTest, completed: window.browserTestProgress?.length, last: window.browserTestProgress?.at(-1) })",
          returnByValue: true,
        },
        sessionId,
      );
      const errors = events
        .filter(
          ({ method, sessionId: id }) =>
            method === "Runtime.exceptionThrown" && id === sessionId,
        )
        .slice(-4);
      throw new Error(
        `Browser regressions timed out. ${JSON.stringify({ diagnostic: diagnostic.value, errors })}`,
      );
    }
    for (const test of result)
      console.log(
        `${test.error ? "FAIL" : "PASS"} ${test.name}${test.error ? `\n${test.error}` : ""}`,
      );
    if (result.some((test) => test.error)) process.exitCode = 1;
  }
} finally {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.reject(new Error("Browser runner closed"));
  }
  socket?.terminate();
  if (browser && browser.exitCode === null) {
    const exited = once(browser, "exit");
    browser.kill();
    const force = setTimeout(() => browser.kill("SIGKILL"), 2000);
    await exited;
    clearTimeout(force);
  }
  await fixture?.close();
  server?.httpServer?.closeAllConnections();
  await server?.close();
  // Chrome helpers can still be closing files after the main process exits.
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
