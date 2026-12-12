// HTTP debug and production HTTPS integration. All fixture data is disposable.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createHash, X509Certificate } from "node:crypto";
import { createServer as httpServer, request as httpRequest } from "node:http";
import { createServer as httpsServer } from "node:https";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await pause(25);
  }
}
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
function proxy(port, forwarded = false, legacyMetrics = false) {
  return (req, res) => {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: {
          ...req.headers,
          ...(forwarded
            ? { "x-forwarded-proto": "https", "x-forwarded-for": "127.0.0.1" }
            : {}),
        },
      },
      (response) => {
        if (legacyMetrics)
          delete response.headers["x-chat-client-metrics-series"];
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      },
    );
    upstream.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  };
}

export async function startRemoteServer(
  root,
  vitePort,
  wildcard = false,
  sameOrigin = false,
  plainHttp = false,
  offlinePwa = false,
  olderServer = false,
) {
  const work = await mkdtemp(join(tmpdir(), "commonroom-remote-browser-"));
  const servers = [];
  const connections = new Set();
  const apiRequests = [];
  function recordApi(req, res) {
    const record = { method: req.method, path: req.url, mediaIds: [] };
    apiRequests.push(record);
    res.on("finish", () => {
      record.status = res.statusCode;
    });
    if (req.method === "POST" && req.url.endsWith("/api/media/resolve")) {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        record.mediaIds = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ).items.map((item) => item.id);
      });
    }
  }
  let apiPort;
  let pauseSockets = false;
  let online = true;
  let rejectNextSync = false;
  function track(...listeners) {
    for (const server of listeners) {
      servers.push(server);
      server.on("connection", (connection) => {
        connections.add(connection);
        connection.on("close", () => connections.delete(connection));
      });
    }
  }
  let child, socket;
  let logs = "";
  const close = async () => {
    socket?.terminate();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      await stopped;
      clearTimeout(force);
    }
    // closeAllConnections excludes upgraded sockets. Destroy every connection
    // owned by these disposable fixtures so successful browser runs can exit.
    for (const connection of connections) connection.destroy();
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
    await rm(work, { recursive: true, force: true });
  };
  try {
    await promisify(execFile)("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(work, "key.pem"),
      "-out",
      join(work, "cert.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=commonroom-browser-test",
      "-addext",
      "subjectAltName=DNS:ui.test,DNS:api.test,DNS:store.test",
    ]);
    const tls = {
      key: await readFile(join(work, "key.pem")),
      cert: await readFile(join(work, "cert.pem")),
    };
    const publicServer = (handler) =>
      plainHttp ? httpServer(handler) : httpsServer(tls, handler);
    const scheme = plainHttp ? "http" : "https";
    const uiPath = offlinePwa ? "/commonroom/" : "/";
    const ui = publicServer((req, res) => {
      if (!online) {
        req.socket.destroy();
        return;
      }
      // Never send this isolated browser's default bootstrap to an existing dev backend.
      if (sameOrigin && req.url.startsWith("/server/")) {
        recordApi(req, res);
        if (rejectNextSync && req.url === "/server/api/sync") {
          rejectNextSync = false;
          res.writeHead(503).end();
          return;
        }
        // Match auto/debug.sh's preview: HTTP GETs lack browser Fetch Metadata.
        if (plainHttp && !req.headers.origin && !req.headers["sec-fetch-site"])
          req.headers.origin = uiOrigin;
        proxy(apiPort, !plainHttp)(req, res);
      } else if (req.url.startsWith(`${uiPath}api/`)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Please log in." }));
      } else {
        if (offlinePwa && req.url.startsWith(uiPath))
          req.url = req.url.slice(uiPath.length - 1);
        proxy(vitePort)(req, res);
      }
    });
    track(ui);
    const uiOrigin = `${scheme}://ui.test:${await listen(ui)}`;
    const objects = new Map();
    const storageRequests = [];
    const storageHandler = async (req, res) => {
      const url = new URL(req.url, "http://storage.test");
      storageRequests.push({
        method: req.method,
        path: url.pathname,
        origin: req.headers.origin,
        cookie: req.headers.cookie,
      });
      if (req.headers.origin === uiOrigin)
        res.setHeader("Access-Control-Allow-Origin", uiOrigin);
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, HEAD, PUT",
          "Access-Control-Allow-Headers":
            "content-type, range, x-amz-meta-client-filename, x-amz-meta-client-content-type, x-amz-meta-client-client, x-amz-meta-client-label",
        });
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const source = req.headers["x-amz-copy-source"];
        if (source) {
          const bytes = objects.get(
            `/${decodeURIComponent(source).replace(/^\/+/, "")}`,
          );
          if (!bytes) {
            res.writeHead(404);
            res.end();
            return;
          }
          objects.set(url.pathname, bytes);
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end("<CopyObjectResult><ETag>test</ETag></CopyObjectResult>");
        } else {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          objects.set(url.pathname, Buffer.concat(chunks));
          res.writeHead(200);
          res.end();
        }
        return;
      }
      if (req.method === "DELETE") {
        objects.delete(url.pathname);
        res.writeHead(204);
        res.end();
        return;
      }
      const bytes = objects.get(url.pathname);
      if (!bytes) {
        res.writeHead(404);
        res.end();
        return;
      }
      const range = /^bytes=(\d+)-(\d*)$/u.exec(req.headers.range ?? "");
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2]
        ? Math.min(Number(range[2]), bytes.length - 1)
        : bytes.length - 1;
      const body = bytes.subarray(start, end + 1);
      res.setHeader(
        "Content-Type",
        url.searchParams.get("response-content-type") ??
          "application/octet-stream",
      );
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Length", body.length);
      if (url.searchParams.has("response-content-disposition"))
        res.setHeader(
          "Content-Disposition",
          url.searchParams.get("response-content-disposition"),
        );
      if (range)
        res.setHeader("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
      res.writeHead(range ? 206 : 200);
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const internalStorage = httpServer((req, res) => {
      storageHandler(req, res).catch((error) => {
        res.destroy(error);
      });
    });
    const publicStorage = publicServer((req, res) => {
      storageHandler(req, res).catch((error) => {
        res.destroy(error);
      });
    });
    track(internalStorage, publicStorage);
    const internalStorageOrigin = `http://127.0.0.1:${await listen(internalStorage)}`;
    const storageOrigin = `${scheme}://${plainHttp ? "ui.test" : "store.test"}:${await listen(publicStorage)}`;
    const apiProxy = publicServer((req, res) => {
      recordApi(req, res);
      if (
        olderServer &&
        req.method === "GET" &&
        req.url === "/server/api/version"
      ) {
        res.writeHead(200, {
          "Access-Control-Allow-Origin": uiOrigin,
          "Access-Control-Allow-Credentials": "true",
          "Content-Type": "application/json",
        });
        res.end(
          JSON.stringify({
            server_version: "0.0.1",
            server_commit: "older",
            ui_build: null,
          }),
        );
        return;
      }
      proxy(apiPort, true, olderServer)(req, res);
    });
    const upgrade = async (req, incoming, head) => {
      if (pauseSockets) {
        incoming.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        return;
      }
      const { connect } = await import("node:net");
      const upstream = connect(apiPort, "127.0.0.1", () => {
        upstream.write(
          `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries({
            ...req.headers,
            "x-forwarded-proto": "https",
            "x-forwarded-for": "127.0.0.1",
          })
            .map(([name, value]) => `${name}: ${value}`)
            .join("\r\n")}\r\n\r\n`,
        );
        if (head.length) upstream.write(head);
        incoming.pipe(upstream).pipe(incoming);
      });
      upstream.on("error", () => incoming.destroy());
      incoming.on("error", () => upstream.destroy());
      incoming.on("close", () => upstream.destroy());
    };
    apiProxy.on("upgrade", upgrade);
    if (sameOrigin) ui.on("upgrade", upgrade);
    track(apiProxy);
    const apiOrigin = `${scheme}://api.test:${await listen(apiProxy)}`;
    const base = `${sameOrigin ? uiOrigin : apiOrigin}/server/`;
    const data = join(work, "data");
    await mkdir(data);
    await mkdir(join(work, "downloads"));
    await writeFile(
      join(data, "config.json"),
      JSON.stringify({
        production: !plainHttp,
        origins: wildcard ? ["*"] : [uiOrigin],
        bind: "127.0.0.1:0",
        base_url: "/server/",
        ...(plainHttp ? {} : { server: { client_metrics_sample_percent: 25 } }),
        s3: {
          endpoint: internalStorageOrigin,
          public_endpoint: storageOrigin,
          bucket: "test",
          region: "us-east-1",
          path_style: true,
        },
      }),
    );
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("CHAT_")),
    );
    Object.assign(env, {
      CHAT_DATA: data,
      CHAT_S3_ACCESS_KEY: "test-only",
      CHAT_S3_SECRET_KEY: "test-only-secret",
      RUST_LOG: "chat=info",
    });
    child = spawn(join(root, "../target/debug/chatd"), [], {
      cwd: work,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", (error) => {
      logs += error.stack;
    });
    child.stdout.on("data", (chunk) => {
      logs += chunk;
    });
    child.stderr.on("data", (chunk) => {
      logs += chunk;
    });
    await until(() => {
      if (child.exitCode !== null) throw new Error(logs);
      return logs.includes("Chat server ready");
    }, "Rust startup");
    apiPort = Number(/address=127\.0\.0\.1:(\d+)/u.exec(logs)?.[1]);
    assert.ok(apiPort, logs);
    child.stdin.write(
      "/user new alice remote-test-password admin\n/user new bob other-test-password user\n/room new files\n/room add alice #files\n",
    );
    await until(() => logs.includes("alice added to #files"), "accounts");
    if (plainHttp) {
      child.stdin.write("/room new other\n/room add alice #other\n");
      await until(
        () => logs.includes("alice added to #other"),
        "HTTP second room",
      );
    }
    const direct = `http://127.0.0.1:${apiPort}/server/`;
    let cookie;
    async function api(path, body) {
      const response = await fetch(new URL(`api/${path}`, direct), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Origin: uiOrigin,
          "X-Forwarded-Proto": "https",
          ...(cookie ? { Cookie: cookie } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok)
        throw new Error(
          `${path}: ${response.status} ${await response.text()}\n${logs}`,
        );
      return response;
    }
    const login = await api("login", {
      username: "alice",
      password: "remote-test-password",
    });
    cookie = login.headers.get("set-cookie").split(";")[0];
    const account = await (await api("me")).json();
    const room = account.rooms.find((room) => room.name === "files");
    assert.ok(room, JSON.stringify(account));
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ZkAAAAASUVORK5CYII=",
      "base64",
    );
    const noteBytes = Buffer.from("Downloaded from the remote server.\n");
    async function upload(
      bytes,
      filename,
      avatar = false,
      conversation = room.id,
    ) {
      const prefix = avatar ? "avatars/uploads" : "media/uploads";
      const ticket = await (
        await api(
          prefix,
          avatar
            ? { size: bytes.length, upload_id: crypto.randomUUID() }
            : { conversation_id: conversation, filename, size: bytes.length },
        )
      ).json();
      const target = new URL(ticket.upload.url);
      const upload = await fetch(
        `${internalStorageOrigin}${target.pathname}${target.search}`,
        { method: "PUT", headers: ticket.upload.headers, body: bytes },
      );
      assert.equal(upload.status, 200);
      return (await api(`${prefix}/${ticket.media_id}/complete`, {})).json();
    }
    const image = await upload(png, "remote.png");
    const note = await upload(noteBytes, "remote-note.txt");
    const html = await upload(
      Buffer.from(
        "<!doctype html><html><body>Remote preview verified</body></html>",
      ),
      "remote-preview.html",
    );
    const wave = Buffer.alloc(4044);
    wave.write("RIFF");
    wave.writeUInt32LE(wave.length - 8, 4);
    wave.write("WAVE", 8);
    wave.write("fmt ", 12);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(8000, 24);
    wave.writeUInt32LE(16000, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write("data", 36);
    wave.writeUInt32LE(4000, 40);
    const audio = await upload(wave, "remote.wav");
    const avatar = await upload(png, "avatar.png", true);
    const frames = [];
    async function openSeedSocket() {
      socket?.close();
      const start = frames.length;
      socket = new WebSocket(`${direct.replace("http:", "ws:")}ws`, {
        headers: {
          Origin: uiOrigin,
          Cookie: cookie,
          "X-Forwarded-Proto": "https",
        },
      });
      socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
      await once(socket, "open");
      await until(
        () => frames.slice(start).some((frame) => frame.kind === "snapshot"),
        "seed snapshot",
      );
    }
    await openSeedSocket();
    if (offlinePwa) {
      for (let index = 0; index < 55; index++) {
        if (index === 28) await openSeedSocket();
        const id = 100 + index;
        socket.send(
          JSON.stringify({
            id,
            room: "files",
            text: index === 0 ? "Older saved message" : `History row ${index}`,
          }),
        );
        await until(
          () => frames.some((frame) => frame.id === id),
          "seed history",
        );
        const result = frames.find((frame) => frame.id === id);
        assert.notEqual(result.kind, "error", JSON.stringify(result));
      }
    }
    socket.send(
      JSON.stringify({
        id: 1,
        room: "files",
        text: `![Remote image](${image.path})\n[remote-note.txt](${note.path})\n[remote-preview.html](${html.path} "media:html")\n[remote.wav](${audio.path} "media:audio")`,
        markdown: true,
      }),
    );
    await until(
      () => frames.some((frame) => frame.id === 1),
      "seed attachment message",
    );
    assert.notEqual(
      frames.find((frame) => frame.id === 1).kind,
      "error",
      JSON.stringify(frames),
    );
    return {
      url: offlinePwa ? `${uiOrigin}${uiPath}` : uiOrigin,
      base,
      work,
      storageOrigin,
      noteBytes,
      notePath: note.path,
      storageRequests,
      apiRequests,
      pauseSockets(value) {
        pauseSockets = value;
      },
      setOnline(value) {
        online = value;
      },
      failNextSync() {
        rejectNextSync = true;
      },
      async postBackgroundMessage() {
        await openSeedSocket();
        const id = 801;
        socket.send(
          JSON.stringify({
            id,
            room: "files",
            text: "Saved by background sync",
          }),
        );
        await until(
          () => frames.some((frame) => frame.id === id),
          "background message sent",
        );
        assert.notEqual(frames.find((frame) => frame.id === id).kind, "error");
      },
      async revokeBrowserSession() {
        const { account_id, devices } = await (
          await api("session/devices")
        ).json();
        const browser = devices.filter((device) => !device.current);
        assert.equal(
          browser.length,
          1,
          "the fixture has one browser session to revoke",
        );
        await api("session/devices", { account_id, device_id: browser[0].id });
      },
      sameOrigin,
      plainHttp,
      certificateSpki: createHash("sha256")
        .update(
          new X509Certificate(tls.cert).publicKey.export({
            type: "spki",
            format: "der",
          }),
        )
        .digest("base64"),
      png,
      seedSticker: () => upload(png, "remote-sticker.png", false, "@library"),
      mediaPaths: [
        image.path,
        new URL(`api/avatars/${avatar.media_id}/file`, base).pathname,
      ],
      close,
      get logs() {
        return logs;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function runRemoteServer({
  command,
  sessionId,
  fixture,
  events,
  offlinePwa,
  publishUpdate,
  olderServer,
}) {
  const scopePath = new URL(fixture.url).pathname;
  const mediaCacheName = JSON.stringify(
    scopePath === "/" ? "commonroom-media" : `commonroom-media:${scopePath}`,
  );
  async function evaluate(expression, targetSession = sessionId) {
    const result = await command(
      "Runtime.evaluate",
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      targetSession,
    );
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text,
      );
    return result.result.value;
  }
  async function wait(expression, label, timeout) {
    await until(() => evaluate(expression), label, timeout);
  }
  async function downloadInPlace(selector, label) {
    await command("Target.setDiscoverTargets", { discover: true });
    const before = await evaluate("[location.href, performance.timeOrigin]");
    const firstEvent = events.length;
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)}).click()`,
    );
    await until(
      () =>
        events
          .slice(firstEvent)
          .some(
            (event) =>
              event.method === "Browser.downloadProgress" &&
              event.params.state === "completed",
          ),
      label,
    );
    assert.deepEqual(
      await evaluate("[location.href, performance.timeOrigin]"),
      before,
    );
    assert.ok(
      !events
        .slice(firstEvent)
        .some(
          (event) =>
            event.method === "Target.targetCreated" &&
            event.params.targetInfo.type === "page",
        ),
      "download does not open a new browser tab",
    );
  }
  const flushClientMetrics = () =>
    evaluate(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      try {
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        delete document.hidden;
      }
    })()`);
  const pageBuild = `document.querySelector('meta[name="commonroom-build"]')?.content`;
  const controllerBuild = `new Promise(resolve => {
    const controller = navigator.serviceWorker.controller;
    if (controller?.state !== "activated") return resolve(null);
    const channel = new MessageChannel();
    const finish = (build) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(build);
    };
    const timer = setTimeout(() => finish(null), 300);
    channel.port1.onmessage = ({ data }) => finish(data);
    controller.postMessage("commonroom-app:build", [channel.port2]);
  })`;
  async function pressEnter() {
    for (const type of ["keyDown", "keyUp"])
      await command(
        "Input.dispatchKeyEvent",
        {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        },
        sessionId,
      );
  }
  await command("Network.enable", {}, sessionId);
  await command("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: join(fixture.work, "downloads"),
    eventsEnabled: true,
  });
  await wait('!!document.querySelector(".login-server-trigger")', "login gear");
  await evaluate('document.querySelector(".login-server-trigger").click()');
  await wait('!!document.querySelector("#login-server-url")', "settings card");
  await evaluate(
    `document.querySelector("#login-server-url").value=${JSON.stringify(fixture.base)}; document.querySelector("#login-server-url").dispatchEvent(new Event("input",{bubbles:true}));`,
  );
  await pause(30);
  await evaluate(
    'document.querySelector(".login-server-card").requestSubmit()',
  );
  await wait('!document.querySelector(".login-server-card")', "saved settings");
  await evaluate(
    'document.querySelector("#username").value="alice"; document.querySelector("#username").dispatchEvent(new Event("input",{bubbles:true})); document.querySelector("#password").value="remote-test-password"; document.querySelector("#password").dispatchEvent(new Event("input",{bubbles:true}));',
  );
  await pause(30);
  await evaluate('document.querySelector(".login-card form").requestSubmit()');
  await wait(
    '!!document.querySelector(".device-sign-in-dialog[open]")',
    "keep signed in prompt",
  );
  await evaluate(
    'document.querySelector(".device-sign-in-dialog .primary").click()',
  );
  await wait('!!document.querySelector(".chat-shell")', "cross-site login");
  await wait(
    'document.querySelector(".connection")?.textContent.includes("Connected") || document.querySelector(".connection")?.classList.contains("online")',
    "cross-site WSS",
  );
  async function openSettings() {
    await evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
    await wait(
      '!!document.querySelector("#user-profile")',
      "profile settings open",
    );
  }
  if (olderServer) {
    await wait(
      'document.querySelector(".server-compatibility-warning")?.textContent.includes("0.0.1")',
      "older server is identified as a compatibility warning",
    );
    if (publishUpdate) {
      const { build: next } = await publishUpdate();
      await evaluate('window.dispatchEvent(new Event("online"))');
      await wait(
        `${controllerBuild}.then(build => build === ${JSON.stringify(next)})`,
        "new UI worker activates independently of server compatibility",
      );
    }
    await openSettings();
    assert.ok(
      await evaluate(
        '!!document.querySelector("#user-profile .server-compatibility-warning") && !document.querySelector(".app-update-row")',
      ),
      "compatibility warning takes the place of the update prompt",
    );
    await flushClientMetrics();
    await wait(
      "window.clientMetricBatches.length > 0",
      "legacy server continues to receive client batches",
    );
    assert.ok(
      await evaluate(
        "window.clientMetricBatches.every(batch => batch.rows.every(([index]) => index < 68))",
      ),
      "a server without the series header receives only the prior metric indices",
    );
    console.log("PASS older cross-origin server shows a compatibility warning");
    return;
  }
  if (offlinePwa) {
    assert.ok(
      await evaluate(`(() => {
        const indicator = document.querySelector(".connection.online");
        const dot = indicator.querySelector("i");
        const label = indicator.querySelector(".visually-hidden");
        return indicator.getBoundingClientRect().width === dot.getBoundingClientRect().width &&
          getComputedStyle(label).position === "absolute";
      })()`),
      "the connection indicator visibly occupies only the dot",
    );
    const image = new URL(fixture.mediaPaths[0], fixture.base).href;
    await wait(
      "!!navigator.serviceWorker.controller",
      "production worker controls the app",
    );
    assert.deepEqual(
      (await command("Page.getInstallabilityErrors", {}, sessionId))
        .installabilityErrors,
      [],
    );
    const showOlder = `(() => {
      const list = document.querySelector(".message-list");
      list.scrollTop = 0;
      list.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      return list.textContent.includes("Older saved message");
    })()`;
    await wait(
      `document.querySelector('.message-list img[alt="Remote image"]')?.naturalWidth === 1`,
      "online attachment appears",
    );
    await wait(
      `caches.open(${mediaCacheName}).then(cache => cache.match(${JSON.stringify(image)})).then(Boolean)`,
      "complete image stored",
    );
    await until(
      () =>
        fixture.apiRequests.some(
          ({ path, status }) =>
            path.startsWith("/server/api/history?") && status === 200,
        ),
      "a rendered history window was loaded beyond the startup tail",
    );
    await wait(showOlder, "older messages are actually loaded while online");
    const showMedia = () =>
      evaluate('document.querySelector(".conversation-info-trigger").click()');
    const closeMedia = () =>
      evaluate(
        "document.querySelector('[aria-label=\"Close Group Info\"]').click()",
      );
    const recentMedia =
      '!!document.querySelector(".conversation-media-strip li")';
    await showMedia();
    await wait(recentMedia, "recent media list is loaded while online");
    await closeMedia();
    await wait(
      '!document.querySelector(".conversation-media-strip")',
      "conversation info closed",
    );
    await command(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: "dark" }] },
      sessionId,
    );
    assert.equal(
      await evaluate(`fetch(${JSON.stringify(new URL("api/preferences", fixture.base))}, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({values: {theme: "light"}, initialize: false}),
      }).then(response => response.status)`),
      200,
      "the signed-in account selects a light theme",
    );
    const lightChrome =
      "document.documentElement.dataset.theme === 'light' && document.querySelector('meta[name=theme-color]').content === '#f4f4f5'";
    await wait(
      `(${lightChrome}) &&
        JSON.parse(localStorage.getItem("commonroom-startup-appearance:" + new URL(".", document.baseURI).href))?.theme === "light"`,
      "the connected app saves the account's light theme for its next startup",
    );

    const freshShell = new URL(fixture.url);
    freshShell.searchParams.set("fresh-shell", "1");
    freshShell.hash = "room=files";
    fixture.pauseSockets(true);
    await command(
      "Network.setBypassServiceWorker",
      { bypass: true },
      sessionId,
    );
    await command(
      "Network.setBlockedURLs",
      { urls: ["*/server/api/me*"] },
      sessionId,
    );
    const appearanceProbe = await command(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `new MutationObserver((_, observer) => {
        if (!document.documentElement?.dataset.theme) return;
        window.firstTheme = document.documentElement.dataset.theme;
        window.firstChrome = document.querySelector('meta[name=theme-color]').content;
        observer.disconnect();
      }).observe(document, { subtree: true, attributes: true, childList: true });`,
      },
      sessionId,
    );
    await command("Page.navigate", { url: freshShell.href }, sessionId);
    try {
      await wait(
        `location.search === "?fresh-shell=1" &&
          !document.querySelector('meta[name="commonroom-cached-start"]') &&
          document.querySelector(".message-list")?.textContent.includes("remote-note.txt") &&
          !document.querySelector(".connection.online") &&
          !document.querySelector("#app > .loading") &&
          window.firstTheme === "light" && window.firstChrome === "#f4f4f5" &&
          (${lightChrome})`,
        "a network-served shell restores the light chat while both refresh paths are blocked",
      );
    } catch (cause) {
      const observed = await evaluate(`({
        url: location.href,
        cachedShell: !!document.querySelector('meta[name=commonroom-cached-start]'),
        firstTheme: window.firstTheme,
        firstChrome: window.firstChrome,
        theme: document.documentElement.dataset.theme,
        chrome: document.querySelector('meta[name=theme-color]')?.content,
        chat: !!document.querySelector(".chat-shell"),
        opening: !!document.querySelector("#app > .loading"),
        connection: document.querySelector(".connection")?.className,
        savedAppearance: localStorage.getItem("commonroom-startup-appearance:" + new URL(".", document.baseURI).href),
      })`);
      throw new Error(JSON.stringify(observed), { cause });
    }
    await command(
      "Page.removeScriptToEvaluateOnNewDocument",
      { identifier: appearanceProbe.identifier },
      sessionId,
    );
    await command("Network.setBlockedURLs", { urls: [] }, sessionId);
    await command(
      "Network.setBypassServiceWorker",
      { bypass: false },
      sessionId,
    );
    fixture.pauseSockets(false);
    await evaluate('window.dispatchEvent(new Event("online"));');
    await wait(
      '!!document.querySelector(".connection.online")',
      "startup cache reconciles with the live chat",
    );
    const network = (offline) =>
      command(
        "Network.emulateNetworkConditions",
        {
          offline,
          latency: 0,
          downloadThroughput: offline ? 0 : -1,
          uploadThroughput: offline ? 0 : -1,
        },
        sessionId,
      );
    await command(
      "Network.setCacheDisabled",
      { cacheDisabled: true },
      sessionId,
    );
    fixture.setOnline(false);
    await network(true);
    const cold = new URL(fixture.url);
    cold.searchParams.set("offline-probe", "1");
    cold.hash = "room=files";
    await command("Page.navigate", { url: "about:blank" }, sessionId);
    await command("Page.navigate", { url: cold.href }, sessionId);
    await wait(
      'document.querySelector(".connection.offline")?.textContent.includes("Offline") && document.querySelector(".message-list")?.textContent.includes("remote-note.txt")',
      "cold offline app displays the saved conversation",
    );
    await wait(
      `document.querySelector('.message-list img[alt="Remote image"]')?.naturalWidth === 1`,
      "saved image displays when re-opening offline",
    );
    await wait(
      showOlder,
      "previously loaded history beyond the startup tail renders offline",
    );
    await evaluate(
      'document.querySelector(".message-list").scrollTop = document.querySelector(".message-list").scrollHeight',
    );
    await evaluate(`(() => {
      const input = document.querySelector('textarea[name="message"]');
      input.value = 'Offline draft stays here';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait(
      '!document.querySelector(".send-button").disabled',
      "offline draft",
    );
    await evaluate('document.querySelector(".send-button").click()');
    await wait(
      'document.querySelector(".message-list").textContent.includes("You’re offline") && document.querySelector(\'textarea[name="message"]\').value === "Offline draft stays here"',
      "offline send reports the network failure and keeps the draft",
    );
    await showMedia();
    await wait(recentMedia, "saved recent media list opens offline");
    await closeMedia();
    await evaluate(`new Promise(resolve => {
      navigator.locks.request(${mediaCacheName}, () => new Promise(unlock => {
        window.releaseTestMediaCacheLock = unlock;
        resolve();
      }));
    })`);
    await openSettings();
    await evaluate(
      `document.querySelector('[data-profile-page="storage"]').click()`,
    );
    const editLimit = `document.querySelector('[aria-label="Edit cache limit"]')`;
    const limitPicker = `document.querySelector('.storage-limit-editor [aria-haspopup="listbox"]')`;
    const limitOptions = `document.querySelector('.storage-limit-editor [role="listbox"]:not([inert])')`;
    const saveLimit = `document.querySelector('[aria-label="Save cache limit"]')`;
    const currentLimit = (button) =>
      `${button}?.form.querySelector(".storage-settings-value").textContent`;
    await wait(
      `${currentLimit(editLimit)} === "256 MiB"`,
      "storage settings show the default budget",
    );
    await wait(
      'document.querySelector("[data-storage-usage]")?.textContent.endsWith("B")',
      "storage usage is available while another cache write holds the lock",
    );
    await evaluate(`${editLimit}.click()`);
    await wait(
      `Boolean(${limitPicker}?.getClientRects().length) && ${limitPicker}.textContent === "256 MiB"`,
      "the pencil reveals the cache limit dropdown with the saved value",
    );
    assert.equal(
      await evaluate(`getComputedStyle(${editLimit}).borderTopWidth`),
      "0px",
    );
    const pickerMotion = await evaluate(`(async () => {
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      ${limitPicker}.click();
      for (let frame = 0; frame < 12; frame++) {
        await new Promise(requestAnimationFrame);
        const options = ${limitOptions};
        if (options?.getAnimations().some(animation => animation.effect?.target === options))
          return "animated";
      }
      return reduced ? "reduced" : "missing";
    })()`);
    assert.notEqual(
      pickerMotion,
      "missing",
      "the cache limit listbox animates when motion is enabled",
    );
    assert.ok(
      await evaluate(`(() => {
        const options = ${limitOptions};
        const row = options.closest(".security-settings-rows");
        return getComputedStyle(options).backgroundColor === getComputedStyle(row).backgroundColor;
      })()`),
      "cache limit options use the same themed surface as the settings rows",
    );
    await evaluate(`(() => {
      const options = ${limitOptions}.querySelectorAll('[role="option"]');
      [...options].find(option => option.textContent === "512 MiB").click();
    })()`);
    await wait(
      `Boolean(${saveLimit}?.querySelector(".picker-icon")) && ${currentLimit(saveLimit)} === "256 MiB"`,
      "choosing a limit shows a checkmark and keeps the saved value",
    );
    await evaluate(`${saveLimit}.click()`);
    await wait(
      `${currentLimit(editLimit)} === "512 MiB" && !${limitPicker}`,
      "storage budget can be saved while the cache write is active",
    );
    await evaluate("window.releaseTestMediaCacheLock()");
    await evaluate(
      `document.querySelector('[aria-label="Close profile"]')?.click()`,
    );
    await wait(
      '!document.querySelector("#user-profile")',
      "profile settings closed",
    );
    fixture.setOnline(true);
    await network(false);
    await wait('!!document.querySelector(".connection.online")', "reconnect");
    await openSettings();
    await evaluate(
      `document.querySelector('[data-profile-page="storage"]').click()`,
    );
    await wait(
      `${currentLimit(editLimit)} === "512 MiB"`,
      "storage reopens with the saved limit after reconnect",
    );
    const purge = `document.querySelector('[aria-label="Purge cache"]')`;
    const usage = 'document.querySelector("[data-storage-usage]")';
    await wait(`${purge}?.disabled === false`, "cached media can be purged");
    assert.equal(
      await evaluate(`${usage}.previousElementSibling.textContent`),
      "Usage",
    );
    const purgeDialog = 'document.querySelector("dialog.storage-purge-dialog")';
    const confirmDialog = `(${purgeDialog}?.open ? ${purgeDialog} : null)`;
    const savedMedia = `caches.open(${mediaCacheName}).then(cache => cache.match(${JSON.stringify(image)})).then(Boolean)`;
    await evaluate(`${purge}.click()`);
    await wait(
      `${confirmDialog}?.querySelector("h2").textContent === "Purge cache?"`,
      "purging media asks for confirmation",
    );
    assert.equal(await evaluate("document.activeElement.value"), "cancel");
    assert.ok(
      await evaluate(savedMedia),
      "opening confirmation keeps the cache",
    );
    await evaluate(
      `${confirmDialog}.querySelector('[value="cancel"]').click()`,
    );
    await wait(
      `!${purgeDialog} && !${purge}.disabled`,
      "cancel keeps purge available",
    );
    assert.ok(await evaluate(savedMedia), "cancel leaves media cached");
    await evaluate(
      `document.querySelector('[aria-label="Close profile"]')?.click()`,
    );
    await wait(
      '!document.querySelector("#user-profile")',
      "profile settings closed after canceling purge",
    );
    if (publishUpdate) {
      const holder = await command("Target.createTarget", {
        url: new URL("commonroom-build.json", fixture.url).href,
        background: true,
      });
      const { sessionId: holderSession } = await command(
        "Target.attachToTarget",
        {
          targetId: holder.targetId,
          flatten: true,
        },
      );
      await until(
        () =>
          evaluate(
            `location.origin === ${JSON.stringify(new URL(fixture.url).origin)}`,
            holderSession,
          ),
        "media lock holder is on the app origin",
      );
      await evaluate(
        `new Promise(resolve => {
        navigator.locks.request(${mediaCacheName}, () => new Promise(() => resolve()));
      })`,
        holderSession,
      );
      await command("Page.bringToFront", {}, sessionId);
      const previous = await evaluate(pageBuild);
      await evaluate(
        `navigator.serviceWorker.getRegistration().then(registration => {
          window.updateInstallFailed = false;
          registration.addEventListener("updatefound", () => {
            const worker = registration.installing;
            worker?.addEventListener("statechange", () => {
              if (worker.state === "redundant") window.updateInstallFailed = true;
            });
          }, { once: true });
        })`,
      );
      const { build: next, publishHtml } = await publishUpdate({
        deferHtml: true,
      });
      await evaluate('window.dispatchEvent(new Event("online"))');
      await wait(
        "window.updateInstallFailed",
        "stale HTML prevents installation",
      );
      assert.equal(
        await evaluate(controllerBuild),
        previous,
        "the old worker still controls the page after the failed install",
      );
      await openSettings();
      await wait(
        'document.querySelector(".app-update-row")?.textContent.includes("Preparing update")',
        "the update remains pending until matching HTML is deployed",
      );
      await publishHtml();
      await wait(
        `${controllerBuild}.then(build => build === ${JSON.stringify(next)})`,
        "the update retries and activates after the HTML catches up",
        30_000,
      );
      assert.equal(
        await evaluate(pageBuild),
        previous,
        "the running page keeps its build",
      );
      await wait(
        'document.querySelector(".app-update-row")?.textContent.includes("Refresh to update")',
        "new build is fully prepared before refresh",
      );
      fixture.setOnline(false);
      await network(true);
      await command("Page.reload", {}, sessionId);
      await wait(
        `${pageBuild} === ${JSON.stringify(next)} && document.querySelector('meta[name="commonroom-cached-start"]')?.content === "1" && document.querySelector('textarea[name="message"]')?.value === "Offline draft stays here" && location.hash.includes("room=files")`,
        "normal offline reload works with a held media lock and preserves the route and draft",
      );
      await command("Target.closeTarget", { targetId: holder.targetId });
      fixture.setOnline(true);
      await network(false);
      await wait(
        '!!document.querySelector(".connection.online")',
        "reconnect after update",
      );
    }
    const backgroundRow = `document.querySelector('[data-profile-page="background"]')`;
    await wait(
      `Boolean(${backgroundRow})`,
      "profile settings restored after update",
    );
    await evaluate(`(${backgroundRow}).click()`);
    const syncToggle = `[...document.querySelectorAll("label.profile-toggle-row")].find(label => label.textContent.includes("Sync recent messages in the background"))?.querySelector("input")`;
    await wait(
      `Boolean((${syncToggle}) && !(${syncToggle}).disabled)`,
      "background setting loaded",
    );
    const routineSyncStatus = `/background message sync is off|first successful background message sync|periodic checks are registered|last successful background message sync/i.test(document.querySelector(".profile-settings-content")?.textContent ?? "")`;
    assert.equal(
      await evaluate(routineSyncStatus),
      false,
      "unchecked toggles need no status text",
    );
    await evaluate(`(${syncToggle}).click()`);
    await wait(
      `Boolean((${syncToggle}).checked && !(${syncToggle}).disabled)`,
      "background messages enabled",
    );
    assert.equal(
      await evaluate(routineSyncStatus),
      false,
      "enabled toggles need no routine status text",
    );
    await command("ServiceWorker.enable", {}, sessionId);
    const registrations = () =>
      events
        .filter(
          ({ method }) => method === "ServiceWorker.workerRegistrationUpdated",
        )
        .flatMap(({ params }) => params.registrations);
    await until(
      () =>
        registrations().some(
          ({ scopeURL, isDeleted }) => scopeURL === fixture.url && !isDeleted,
        ),
      "worker registration for background wake",
    );
    const { registrationId } = registrations().find(
      ({ scopeURL, isDeleted }) => scopeURL === fixture.url && !isDeleted,
    );
    const probe = await command("Target.createTarget", {
      url: new URL("commonroom-build.json", fixture.url).href,
      background: true,
    });
    const { sessionId: probeSession } = await command("Target.attachToTarget", {
      targetId: probe.targetId,
      flatten: true,
    });
    await until(
      () =>
        evaluate(
          `location.origin === ${JSON.stringify(new URL(fixture.url).origin)}`,
          probeSession,
        ),
      "the background-state probe is on the app origin",
    );
    const readOfflineRecord = (record) =>
      evaluate(
        `new Promise((resolve, reject) => {
          const open = indexedDB.open("commonroom-offline", 1);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const scope = ${JSON.stringify(fixture.url)};
            const key = ${JSON.stringify(record)} ? [scope, ${JSON.stringify(record)}] : scope;
            const request = db.transaction("accounts").objectStore("accounts").get(key);
            request.onsuccess = () => { db.close(); resolve(request.result); };
            request.onerror = () => { db.close(); reject(request.error); };
          };
        })`,
        probeSession,
      );
    await command("Page.bringToFront", {}, sessionId);
    await command("Page.navigate", { url: "about:blank" }, sessionId);
    await wait(
      'location.href === "about:blank"',
      "chat page closed before background wake",
    );
    await command(
      "ServiceWorker.startWorker",
      { scopeURL: fixture.url },
      sessionId,
    );
    const workerUrl = new URL("media-cache.js", fixture.url).href;
    const workerTarget = async () =>
      (await command("Target.getTargets")).targetInfos.find(
        ({ type, url }) => type === "service_worker" && url === workerUrl,
      );
    await until(workerTarget, "the worker console is available");
    const { sessionId: workerSession } = await command(
      "Target.attachToTarget",
      {
        targetId: (await workerTarget()).targetId,
        flatten: true,
      },
    );
    await command("Runtime.enable", {}, workerSession);
    const syncLogs = () =>
      events
        .filter(
          ({ method, params, sessionId: target }) =>
            target === workerSession &&
            method === "Runtime.consoleAPICalled" &&
            params.type === "debug" &&
            params.args[0]?.value === "[CommonRoom] Background sync",
        )
        .map(({ params }) =>
          Object.fromEntries(
            (params.args[1]?.preview?.properties ?? []).map(
              ({ name, value }) => [name, value],
            ),
          ),
        );
    const reconnectSync = () =>
      command(
        "ServiceWorker.dispatchSyncEvent",
        {
          origin: new URL(fixture.url).origin,
          registrationId,
          tag: "commonroom-reconnect",
          lastChance: false,
        },
        sessionId,
      );
    await fixture.postBackgroundMessage();
    fixture.failNextSync();
    await reconnectSync();
    await until(
      () =>
        fixture.apiRequests.some(
          ({ path, status }) => path === "/server/api/sync" && status === 503,
        ),
      "the first reconnect replay encounters a transient error",
    );
    await until(
      () =>
        syncLogs().some(
          ({ trigger, status }) =>
            trigger === "reconnect" && Number(status) === 503,
        ),
      "the worker logs a failed reconnect with its HTTP status",
    );
    await until(async () => {
      const replay = (await readOfflineRecord())?.replay;
      return replay && replay.inFlight === undefined;
    }, "the failed attempt releases its replay claim");
    await command(
      "ServiceWorker.dispatchPeriodicSyncEvent",
      {
        origin: new URL(fixture.url).origin,
        registrationId,
        tag: "commonroom-periodic",
      },
      sessionId,
    );
    await until(
      () =>
        fixture.apiRequests.some(
          ({ path, status }) => path === "/server/api/sync" && status === 200,
        ),
      "periodic wake can immediately replay after the failed reconnect",
    );
    await until(
      () =>
        syncLogs().some(
          ({ trigger, messages, frames }) =>
            trigger === "periodic" &&
            messages === "applied" &&
            Number(frames) > 0,
        ),
      "the worker logs the number of frames it applied",
    );
    await command("Target.detachFromTarget", { sessionId: workerSession });
    await until(async () => {
      const outcomes = await readOfflineRecord("background-sync-metrics");
      return outcomes?.applied === 1 && outcomes?.failed === 1;
    }, "worker stores both replay outcomes for the next sampled tab");
    fixture.setOnline(false);
    await network(true);
    await command("Page.navigate", { url: cold.href }, sessionId);
    await wait(
      'document.querySelector(".message-list")?.textContent.includes("Saved by background sync")',
      "background replay is visible on the next offline open",
    );
    fixture.setOnline(true);
    await network(false);
    await wait(
      '!!document.querySelector(".connection.online")',
      "reconnect after background replay",
    );
    await until(
      async () => !(await readOfflineRecord("background-sync-metrics")),
      "the sampled tab collects worker outcomes",
    );
    await flushClientMetrics();
    await wait(
      `window.clientMetricBatches.some(batch => [68, 70, 74, 75].every(expected =>
        batch.rows.some(([index]) => index === expected)))`,
      "client batch includes cached launch, first chat latency, and worker outcomes",
    );
    await openSettings();
    await evaluate(
      `document.querySelector('[data-profile-page="storage"]').click()`,
    );
    await wait(
      `${purge}?.disabled === false`,
      "the combined cache can be purged",
    );
    const savedSnapshot = `new Promise((resolve, reject) => {
      const open = indexedDB.open("commonroom-offline", 1);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const request = db.transaction("accounts").objectStore("accounts")
          .get([new URL(".", document.baseURI).href, "snapshot"]);
        request.onsuccess = () => { db.close(); resolve(Boolean(request.result)); };
        request.onerror = () => { db.close(); reject(request.error); };
      };
    })`;
    assert.ok(
      await evaluate(savedSnapshot),
      "offline messages exist before the purge",
    );
    const siblingMedia = `caches.open("commonroom-media:/other-install/")`;
    const siblingKey = JSON.stringify(image);
    await evaluate(
      `${siblingMedia}.then(cache => cache.put(${siblingKey}, new Response("sibling bytes")))`,
    );
    await evaluate(`${purge}.click()`);
    await wait(
      `${confirmDialog}?.querySelector("h2").textContent === "Purge cache?"`,
      "combined purge asks for confirmation",
    );
    await evaluate(`${confirmDialog}.querySelector('[value="purge"]').click()`);
    await wait(
      `${purge}.disabled && ${usage}.textContent === "0 B"`,
      "confirmed purge clears combined cache usage",
    );
    assert.equal(
      await evaluate(savedMedia),
      false,
      "confirmed purge removes cached media",
    );
    assert.equal(
      await evaluate(savedSnapshot),
      false,
      "confirmed purge removes offline messages",
    );
    assert.equal(
      await evaluate(
        `${siblingMedia}.then(cache => cache.match(${siblingKey})).then(Boolean)`,
      ),
      true,
      "purge leaves a sibling installation’s media intact",
    );
    await command("Page.navigate", { url: "about:blank" }, sessionId);
    await command("Page.navigate", { url: cold.href }, sessionId);
    await wait(
      '!!document.querySelector(".connection.online")',
      "live chat reloads after purge",
    );
    await wait(
      savedSnapshot,
      "online reload rebuilds the offline cache before revocation",
    );
    await command("Page.navigate", { url: "about:blank" }, sessionId);
    await wait(
      'location.href === "about:blank"',
      "chat closes before background revocation",
    );
    await evaluate(
      `navigator.serviceWorker.addEventListener("message", ({ data }) => {
        if (data === "commonroom-session:ended") window.backgroundSignout = true;
      })`,
      probeSession,
    );
    await fixture.revokeBrowserSession();
    await reconnectSync();
    await until(
      () =>
        fixture.apiRequests.some(
          ({ path, status }) => path === "/server/api/sync" && status === 401,
        ),
      "worker learns the session was revoked",
    );
    await until(
      async () =>
        (await readOfflineRecord("session-ended"))?.reason === "remote",
      "worker persists the sign-out reason",
    );
    await until(
      () => evaluate("window.backgroundSignout === true", probeSession),
      "worker notifies open clients of the background sign-out",
    );
    await command("Target.closeTarget", { targetId: probe.targetId });
    fixture.setOnline(false);
    await network(true);
    await command("Page.navigate", { url: cold.href }, sessionId);
    await wait(
      'document.querySelector(".login-card") && !document.querySelector(".chat-shell") && document.querySelector("dialog[open]")?.textContent.includes("signed out from another device")',
      "an offline launch shows the prior background sign-out reason",
    );
    console.log(
      "PASS production PWA storage, staged refresh, background replay, offline drafts and remote sign-out",
    );
    return;
  }
  if (fixture.plainHttp) {
    await wait(
      "window.clientMetricBatches.length > 0",
      "automatic debug metrics batch",
    );
    await until(
      () =>
        fixture.apiRequests.some(
          ({ method, path, status }) =>
            method === "POST" && path === "/server/api/drop" && status === 204,
        ),
      "debug metrics accepted",
    );
  } else {
    const dropPath = "/server/api/drop";
    const dropUrl = new URL("api/drop", fixture.base).href;
    const beforeDrop = fixture.apiRequests.length;
    const dropBatch = (id) =>
      evaluate(`fetch(${JSON.stringify(dropUrl)}, {
      method: "POST", credentials: "include", keepalive: true, priority: "low",
      body: JSON.stringify({v: 2, c: 0, id: ${id}, rows: [[26, [1]]]})
    }).then(response => response.status)`);
    assert.equal(await dropBatch(1), 204);
    assert.equal(
      await dropBatch(1),
      204,
      "a retry is acknowledged without merging",
    );
    assert.equal(
      await dropBatch(2),
      429,
      "an account cannot submit another batch immediately",
    );
    assert.deepEqual(
      fixture.apiRequests
        .slice(beforeDrop)
        .filter((req) => req.path === dropPath)
        .map((req) => req.method),
      ["POST", "POST", "POST"],
      "small credentialed telemetry submissions require no CORS preflight",
    );
  }
  // Without a saved account snapshot, HTTP paints the first message while
  // the socket is paused, then supplies a checkpoint for the handshake.
  // Plain HTTP never stores the account snapshot.
  if (!fixture.plainHttp)
    await evaluate(`new Promise((resolve, reject) => {
    const scope = new URL(".", document.baseURI).href;
    const request = indexedDB.open("commonroom-offline", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("accounts", "readwrite");
      tx.objectStore("accounts").delete([scope, "snapshot"]);
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  })`);
  const eventStart = events.length;
  const apiStart = fixture.apiRequests.length;
  fixture.pauseSockets(true);
  const opener = new URL(fixture.url);
  opener.searchParams.set("startup-check", "1");
  opener.hash = "room=files";
  await command("Page.navigate", { url: opener.href }, sessionId);
  await wait(
    'location.search === "?startup-check=1" && document.querySelector(".message-list")?.textContent.includes("remote-note.txt")',
    "messages paint before a socket can connect",
  );
  const startupReads = fixture.apiRequests
    .slice(apiStart)
    .filter(
      (request) =>
        request.path.startsWith("/server/api/me?colors=") &&
        request.path.includes("room=files"),
    );
  assert.deepEqual(
    startupReads.map((request) => request.method),
    ["GET"],
    "one authenticated snapshot request with no preflight before first messages",
  );
  fixture.pauseSockets(false);
  await evaluate('window.dispatchEvent(new Event("online"));');
  await wait(
    'document.querySelector(".connection")?.classList.contains("online")',
    "live socket resumes after initial message paint",
  );
  const resumed = events
    .slice(eventStart)
    .filter(
      (event) =>
        event.method === "Network.webSocketFrameReceived" &&
        event.params.response.opcode === 1,
    )
    .map((event) => JSON.parse(event.params.response.payloadData));
  assert.ok(resumed.some((frame) => frame.kind === "resumed"));
  assert.ok(resumed.every((frame) => frame.kind !== "snapshot"));

  const libraryRequests = () =>
    fixture.apiRequests.filter(
      (request) =>
        request.method === "GET" &&
        request.path.startsWith("/server/api/library"),
    );
  const librariesBefore = libraryRequests().length;
  await evaluate(
    "document.querySelector('[aria-label=\"Open media library\"]').click()",
  );
  await wait(
    "!!document.querySelector('[aria-label=\"Stickers\"]')",
    "library picker",
  );
  await evaluate("document.querySelector('[aria-label=\"Stickers\"]').click()");
  await wait(
    "!!document.querySelector('[aria-label=\"Collections\"] .library-grid')",
    "batched sticker sections",
  );
  assert.equal(
    libraryRequests().length - librariesBefore,
    1,
    "opening the picker fetches Recent and Collections in one request",
  );
  assert.ok(libraryRequests().at(-1).path.includes("sections=true"));
  await evaluate(
    "document.querySelector('[aria-label=\"Open media library\"]').click()",
  );
  await wait('!document.querySelector(".library-picker")', "library dismissal");
  await evaluate(
    '[...document.querySelectorAll(".room-link")].find((element)=>element.textContent.includes("files")).click()',
  );
  if (fixture.plainHttp) {
    await runHttpDebug({
      fixture,
      evaluate,
      wait,
      pressEnter,
      downloadInPlace,
    });
    return;
  }
  await wait(
    `document.querySelector('[aria-label="remote-note.txt"] a')?.href.includes("media-download")`,
    "attachment history",
  );
  await wait(
    '[...document.querySelectorAll(".message-markdown img")].some((image)=>image.complete && image.naturalWidth===1)',
    "remote inline image",
  );
  await wait(
    '[...document.querySelectorAll(".user-avatar")].some((image)=>!image.hidden && image.complete && image.naturalWidth===1)',
    "remote avatar",
  );
  await wait(
    "!!navigator.serviceWorker.controller",
    "media worker controls the UI",
  );
  await command("Page.enable", {}, sessionId);
  await command(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source:
        'window.hardReloadStartedControlled = !!navigator.serviceWorker.controller; Object.defineProperty(AbortSignal, "any", {value:undefined, configurable:true}); Object.defineProperty(AbortSignal, "timeout", {value:undefined, configurable:true});',
    },
    sessionId,
  );
  const storageReads = () =>
    fixture.storageRequests.filter(
      (req) => req.method === "GET" && req.origin === fixture.url,
    ).length;
  const signedLinks = () =>
    fixture.apiRequests.filter((req) => req.path.includes("/link")).length;
  const resolutions = () =>
    fixture.apiRequests.filter((req) =>
      req.mediaIds.includes(fixture.mediaPaths[0].split("/").at(-2)),
    ).length;
  async function hardReload() {
    const previousDocument = await evaluate("performance.timeOrigin");
    await command("Page.reload", { ignoreCache: true }, sessionId);
    await wait(
      `performance.timeOrigin !== ${previousDocument}`,
      "hard reload commits a new document",
    );
    await wait(
      '!!document.querySelector(".chat-shell")',
      "chat after hard reload",
    );
    assert.equal(
      await evaluate("window.hardReloadStartedControlled"),
      false,
      "hard reload starts without service-worker control",
    );
    await wait(
      "!!navigator.serviceWorker.controller",
      "hard reload restores media-cache control",
    );
    await wait(
      '[...document.querySelectorAll(".message-markdown img")].some(image => image.complete && image.naturalWidth === 1)',
      "image after hard reload",
    );
    await wait(
      '[...document.querySelectorAll(".user-avatar")].some(image => !image.hidden && image.complete && image.naturalWidth === 1)',
      "avatar after hard reload",
    );
  }
  await evaluate(`caches.delete(${mediaCacheName})`);
  const coldReads = storageReads();
  await hardReload();
  assert.equal(
    storageReads() - coldReads,
    2,
    "cold reload fetches image and avatar once each",
  );
  // Cache fills outlive response consumption; wait for both persistent entries.
  await wait(
    `caches.open(${mediaCacheName}).then(cache => cache.keys()).then(keys => keys.length === 2)`,
    "completed image cache fills",
  );
  const readsBefore = storageReads(),
    linksBefore = signedLinks(),
    resolutionsBefore = resolutions();
  await hardReload();
  assert.equal(
    storageReads(),
    readsBefore,
    "warm hard reload transfers no storage bytes",
  );
  assert.equal(
    resolutions(),
    resolutionsBefore,
    "warm image reload needs no read authorization RTT",
  );
  assert.equal(
    signedLinks(),
    linksBefore,
    "warm hard reload skips signed-link APIs",
  );
  // Unique playback queries bypass native image-memory reuse and exercise the
  // actual service-worker/CORS/CacheStorage pipeline on every virtual remount.
  async function remountImages() {
    await evaluate(`Promise.all(${JSON.stringify(fixture.mediaPaths)}.flatMap(path => Array.from({length: 20}, (_, index) => new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = resolve;
      image.onerror = () => reject(new Error("Cached remote image failed"));
      image.src = new URL(path + "?playback=" + index, ${JSON.stringify(fixture.base)}).href;
    })))).then(() => true)`);
  }
  await remountImages();
  assert.equal(
    storageReads(),
    readsBefore,
    "40 warm remounts transfer no storage bytes",
  );
  assert.equal(
    signedLinks(),
    linksBefore,
    "warm remounts skip signed-link APIs",
  );
  // A distinct URL keeps application bootstrap requests from warming the
  // preflight entry measured here.
  const snapshotPath = "/server/api/me?preflight-cache";
  const snapshotUrl = new URL("api/me?preflight-cache", fixture.base).href;
  const preflights = () =>
    fixture.apiRequests.filter(
      (req) => req.method === "OPTIONS" && req.path === snapshotPath,
    ).length;
  const beforePreflight = preflights();
  const snapshots = () =>
    fixture.apiRequests.filter(
      (req) => req.method === "GET" && req.path === snapshotPath,
    );
  const requestSnapshot = () =>
    evaluate(`fetch(${JSON.stringify(snapshotUrl)}, {
    credentials: "include", cache: "default", headers: {"X-Chat-Name-Colors": "1"}
  }).then(async r => { if (!r.ok || r.headers.get("Cache-Control") !== "private, no-cache") throw new Error("Snapshot must revalidate privately"); await r.json(); return r.status; })`);
  assert.equal(await requestSnapshot(), 200);
  assert.equal(await requestSnapshot(), 200);
  assert.deepEqual(
    snapshots().map((req) => req.status),
    [200, 304],
    "the browser revalidates an unchanged snapshot and reuses cached JSON",
  );
  // Exceed the browser's default five-second preflight lifetime. The explicit
  // server max-age must reuse OPTIONS while actual authenticated GETs stay live.
  await pause(6100);
  assert.equal(await requestSnapshot(), 200);
  assert.equal(
    preflights() - beforePreflight,
    fixture.sameOrigin ? 0 : 1,
    "three credentialed reads reuse one preflight beyond five seconds",
  );
  assert.equal(snapshots().length, 3, "each read still reaches the server");
  const historyPath = "/server/api/history?view=files&limit=1";
  const historyUrl = new URL(historyPath, fixture.base).href;
  const beforeHistory = fixture.apiRequests.length;
  const readHistory = () =>
    evaluate(`fetch(${JSON.stringify(historyUrl)}, {credentials: "include"})
      .then(async r => {
        if (!r.ok) throw new Error("History read failed");
        return (await r.json()).messages;
      })`);
  const messages = await readHistory();
  assert.equal(messages.length, 1);
  assert.deepEqual(await readHistory(), messages);
  assert.deepEqual(
    fixture.apiRequests
      .slice(beforeHistory)
      .filter((req) => req.method === "GET" && req.path === historyPath)
      .map((req) => req.status),
    [200, 304],
    "repeated history uses the browser's cached page",
  );
  const cookies = await command("Storage.getCookies");
  const session = cookies.cookies.find(
    (cookie) => cookie.name === "chat_session",
  );
  assert.ok(
    session?.secure &&
      session.httpOnly &&
      session.sameSite === (fixture.sameOrigin ? "Strict" : "None") &&
      session.path === "/server/",
    "session cookie retains the deployment-appropriate security attributes",
  );
  await evaluate(
    `document.querySelector('button[aria-label="Preview remote-preview.html"]').click()`,
  );
  await wait(
    'document.querySelector("dialog[open] pre code")?.textContent.includes("Remote preview verified")',
    "remote HTML text preview",
  );
  await evaluate(
    `document.querySelector('dialog[open] button[aria-label="Close media preview"]').click()`,
  );
  await wait('!!document.querySelector("audio[src]")', "signed audio source");
  await evaluate('document.querySelector("audio").play()');
  await wait(
    'document.querySelector("audio").currentTime > 0',
    "remote audio playback",
  );

  await wait('!!document.querySelector("input[type=file]")', "upload control");
  const imageSize = await evaluate(`(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1400;
    const context = canvas.getContext("2d", { alpha: false });
    const pixels = context.createImageData(canvas.width, canvas.height);
    for (let offset = 0; offset < pixels.data.length; offset += 65536) {
      crypto.getRandomValues(pixels.data.subarray(offset, offset + 65536));
    }
    for (let alpha = 3; alpha < pixels.data.length; alpha += 4) {
      pixels.data[alpha] = 255;
    }
    context.putImageData(pixels, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const transfer = new DataTransfer();
    transfer.items.add(new File([blob], "browser-upload.png", { type: blob.type }));
    const picker = document.querySelector("input[type=file]");
    picker.files = transfer.files;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    return blob.size;
  })()`);
  assert.ok(
    imageSize > 4 * 1024 * 1024,
    `expected a large image, got ${imageSize} bytes`,
  );
  await wait(
    `(() => {
      const preview = document.querySelector(".composer-attachment img");
      return preview?.src.startsWith("blob:") && preview.naturalWidth === 1400;
    })()`,
    "large unsent image renders from the local file",
  );
  await pressEnter();
  await wait(
    '[...document.querySelectorAll(".message-markdown img")].some(img => img.alt === "browser-upload.png" && img.naturalWidth === 1400)',
    "large image renders after sending",
  );

  await evaluate(
    'const files=new DataTransfer(); files.items.add(new File(["Browser upload verified"],"browser-upload.txt",{type:"text/plain"})); const picker=document.querySelector("input[type=file]"); picker.focus(); picker.files=files.files; picker.dispatchEvent(new Event("change",{bubbles:true}));',
  );
  await wait(
    'document.querySelector(".media-upload-status")?.textContent.includes("Attachment ready")',
    "cross-site browser upload",
  );
  assert.equal(
    await evaluate(
      'document.activeElement === document.querySelector(".composer textarea")',
    ),
    true,
    "completed attachment upload focuses the message input",
  );
  await pressEnter();
  await wait(
    '[...document.querySelectorAll(".message-markdown a")].some((anchor)=>anchor.textContent==="browser-upload.txt")',
    "published browser upload",
  );

  await evaluate(
    'const input=document.querySelector(".composer textarea"); input.value="Browser remote message verified"; input.dispatchEvent(new Event("input",{bubbles:true}));',
  );
  await pause(30);
  await evaluate('document.querySelector(".composer").requestSubmit()');
  await wait(
    'document.querySelector(".message-list")?.textContent.includes("Browser remote message verified")',
    "message acknowledgement",
  );
  await fixture.seedSticker();
  await evaluate(
    "document.querySelector('[aria-label=\"Open media library\"]').click()",
  );
  await wait(
    "!!document.querySelector('.library-sticker-tile img[src]')",
    "sticker image mounted",
  );
  await wait(
    '[...document.querySelectorAll(".library-sticker-tile img")].some(img => img.complete && img.naturalWidth > 0)',
    "sticker bytes loaded",
  );
  await evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await evaluate(`
    window.dispatchEvent(new ErrorEvent("error", { message: "fixture secret error text" }));
    window.dispatchEvent(new ErrorEvent("error", { message: "ResizeObserver loop completed with undelivered notifications." }));
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Reflect.deleteProperty(document, "hidden");
    true;
  `);
  await wait(
    "window.clientMetricBatches.some(batch => batch.rows.some(([id]) => id === 42))",
    "real browser client metrics flush",
  );
  const telemetry = await evaluate("window.clientMetricBatches");
  assert.ok(
    telemetry.every(
      (batch) => Object.keys(batch).sort().join(",") === "c,id,rows,v",
    ),
  );
  assert.ok(
    telemetry.every(
      (batch) => Number.isInteger(batch.c) && batch.c >= 12 && batch.c < 24,
    ),
  );
  for (const id of [38, 39, 40, 41, 42, 44, 64]) {
    const count = telemetry
      .flatMap((batch) => batch.rows)
      .filter(([metric]) => metric === id)
      .reduce(
        (sum, [, bins]) =>
          sum + bins.reduce((total, count) => total + count, 0),
        0,
      );
    assert.equal(count, 1, `expected one observation for metric ${id}`);
  }
  await evaluate(
    "document.querySelector('[aria-label=\"Open media library\"]').click()",
  );
  await wait(
    '!document.querySelector(".library-picker")',
    "library dismissed after telemetry",
  );
  const deltas = events
    .filter(
      (event) =>
        event.method === "Network.webSocketFrameReceived" &&
        event.params.response.opcode === 1,
    )
    .map((event) => JSON.parse(event.params.response.payloadData))
    .filter((frame) => frame.kind === "conversation_delta");
  assert.ok(
    deltas.some(
      (frame) =>
        frame.upsert.length === 1 &&
        frame.upsert[0].text === "Browser remote message verified",
    ),
  );
  await downloadInPlace(
    '[aria-label="remote-note.txt"] a',
    "remote download completion",
  );
  assert.deepEqual(
    await readFile(join(fixture.work, "downloads", "remote-note.txt")),
    fixture.noteBytes,
  );
  assert.equal(
    new URL(
      events.find((event) => event.method === "Browser.downloadWillBegin")
        .params.url,
    ).origin,
    fixture.url,
  );
  await wait(
    `caches.open(${mediaCacheName}).then(cache => cache.match(new URL(${JSON.stringify(fixture.notePath)}, ${JSON.stringify(fixture.base)}).href)).then(Boolean)`,
    "download fill persisted",
  );
  const readsAfterDownload = storageReads(),
    linksAfterDownload = signedLinks();
  await downloadInPlace(
    '[aria-label="remote-note.txt"] a',
    "cached native download completes",
  );
  assert.equal(
    storageReads(),
    readsAfterDownload,
    "repeated download reuses cached bytes",
  );
  assert.equal(
    signedLinks(),
    linksAfterDownload,
    "repeated download skips signed-link API",
  );
  assert.ok(
    fixture.storageRequests
      .filter((req) => req.method === "GET")
      .every((req) => !req.cookie),
    "storage never receives a chat session cookie",
  );
  await command("Page.reload", {}, sessionId);
  await wait(
    '!!document.querySelector(".chat-shell")',
    "saved server and session after reload",
  );
  await wait(
    'document.querySelector(".connection")?.classList.contains("online")',
    "WSS after reload",
  );
  const readsAfterReload = storageReads(),
    linksAfterReload = signedLinks();
  await remountImages();
  assert.equal(storageReads(), readsAfterReload, "remote bytes survive reload");
  assert.equal(
    signedLinks(),
    linksAfterReload,
    "reload uses persistent canonical keys",
  );
  await evaluate(
    'document.querySelector(".conversation-info-trigger").click()',
  );
  await wait(
    '[...document.querySelectorAll(".conversation-settings-row")].some(button => button.textContent.trim() === "Media and Docs")',
    "room Media and Docs action",
  );
  await evaluate(
    '[...document.querySelectorAll(".conversation-settings-row")].find(button => button.textContent.trim() === "Media and Docs").click()',
  );
  await wait(
    '!!document.querySelector(".conversation-media-tabs")',
    "room media tabs",
  );
  await evaluate(
    '[...document.querySelectorAll(".conversation-media-tabs [role=tab]")].find(button => button.textContent.trim() === "Docs").click()',
  );
  const galleryDownload = 'a[aria-label="Download remote-note.txt"]';
  await wait(
    `!!document.querySelector(${JSON.stringify(galleryDownload)})`,
    "cached Docs download",
  );
  await downloadInPlace(galleryDownload, "Docs gallery download");
  await evaluate('document.querySelector(".signout").click()');
  await wait('!!document.querySelector(".login-server-trigger")', "logout UI");
  assert.equal(
    await evaluate(`fetch(${JSON.stringify(snapshotUrl)}, {
    credentials: "include", cache: "default", headers: {"X-Chat-Name-Colors": "1"}
  }).then(r => r.status)`),
    401,
    "cached preflight approval cannot authorize a logged-out snapshot",
  );
  assert.equal(
    preflights() - beforePreflight,
    fixture.sameOrigin ? 0 : 1,
    "logout still checks authentication with the preflight cached",
  );
  const readsAfterLogout = storageReads();
  assert.equal(
    await evaluate(
      `fetch(new URL(${JSON.stringify(fixture.mediaPaths[0])}, ${JSON.stringify(fixture.base)}), {credentials:"include", cache:"no-store"}).then(r => r.status)`,
    ),
    401,
    "logout denies warm cached bytes",
  );
  assert.equal(storageReads(), readsAfterLogout);
  await evaluate(
    `fetch(new URL("api/login", ${JSON.stringify(fixture.base)}), {method:"POST", credentials:"include", headers:{"Content-Type":"application/json"}, body:JSON.stringify({username:"bob", password:"other-test-password"})}).then(r => {if (!r.ok) throw new Error("Second account login failed");})`,
  );
  const switchedStatus = await evaluate(
    `fetch(new URL(${JSON.stringify(fixture.mediaPaths[0])}, ${JSON.stringify(fixture.base)}), {credentials:"include", cache:"no-store"}).then(r => r.status)`,
  );
  assert.ok(
    [403, 404].includes(switchedStatus),
    "another account cannot read the first account's cached attachment",
  );
  assert.equal(storageReads(), readsAfterLogout);
  await evaluate(
    `fetch(new URL("api/logout", ${JSON.stringify(fixture.base)}), {method:"POST", credentials:"include"})`,
  );
  await evaluate("window.signOutReloadProbe = true");
  await command("Page.reload", {}, sessionId);
  await wait(
    '!window.signOutReloadProbe && !!document.querySelector(".login-server-trigger")',
    "logout after the new document commits",
  );
  await evaluate('document.querySelector(".login-server-trigger").click()');
  await wait(
    `document.querySelector("#login-server-url")?.value === ${JSON.stringify(fixture.base)}`,
    "server persists after logout",
  );
  console.log(
    `PASS real HTTPS ${fixture.sameOrigin ? "same-origin" : "cross-site"} server: settings, login, WSS, messages, avatar, image, audio, HTML preview, upload, cached downloads, cold/warm hard reload and logout`,
  );
}

async function runHttpDebug({
  fixture,
  evaluate,
  wait,
  pressEnter,
  downloadInPlace,
}) {
  assert.equal(
    await evaluate("window.isSecureContext"),
    false,
    "non-loopback HTTP must exercise the actual browser restrictions",
  );
  assert.equal(await evaluate("typeof crypto.randomUUID"), "undefined");
  assert.equal(await evaluate("typeof navigator.serviceWorker"), "undefined");
  await wait(
    '[...document.querySelectorAll(".message-markdown img")].some(image => image.complete && image.naturalWidth === 1)',
    "HTTP inline image",
  );
  await wait(
    '[...document.querySelectorAll(".user-avatar")].some(image => !image.hidden && image.complete && image.naturalWidth === 1)',
    "HTTP avatar",
  );
  assert.equal(
    await evaluate('document.body.textContent.includes("Retry image")'),
    false,
  );
  assert.equal(
    new URL(fixture.url).hostname,
    new URL(fixture.storageOrigin).hostname,
  );
  assert.notEqual(
    new URL(fixture.url).port,
    new URL(fixture.storageOrigin).port,
  );
  const imagePath = fixture.mediaPaths[0];
  const imageLink = imagePath.replace(/\/file$/u, "/link");
  const imageInfo = imagePath.replace(/\/file$/u, "/info");
  const links = () =>
    fixture.apiRequests.filter((request) => request.path === imageLink).length;
  const auth = () =>
    fixture.apiRequests.filter((request) => request.path === imageInfo).length;
  const reads = () =>
    fixture.storageRequests.filter(
      (request) => request.method === "GET" && request.origin === fixture.url,
    ).length;
  const resolutions = () =>
    fixture.apiRequests.filter((request) =>
      request.mediaIds.includes(imagePath.split("/").at(-2)),
    ).length;
  const before = {
    links: links(),
    auth: auth(),
    reads: reads(),
    resolutions: resolutions(),
  };
  for (let pass = 0; pass < 3; pass++) {
    await evaluate(
      '[...document.querySelectorAll(".room-link")].find(button => button.textContent.includes("other")).click()',
    );
    await wait(
      '!document.querySelector(".message-markdown img")',
      "old image unmounted",
    );
    await evaluate(
      '[...document.querySelectorAll(".room-link")].find(button => button.textContent.includes("files")).click()',
    );
    await wait(
      '[...document.querySelectorAll(".message-markdown img")].some(image => image.src.startsWith("blob:") && image.complete && image.naturalWidth === 1)',
      "HTTP image restored from memory",
    );
  }
  assert.equal(
    reads(),
    before.reads,
    "repeated row remounts cannot download storage again",
  );
  assert.equal(
    links(),
    before.links,
    "cached images do not request another signature",
  );
  assert.equal(
    auth(),
    before.auth,
    "valid read leases avoid per-remount info checks",
  );
  assert.equal(
    resolutions(),
    before.resolutions,
    "warm image remounts need no read resolution RTT",
  );

  await evaluate(
    `document.querySelector('button[aria-label="Preview remote-preview.html"]').click()`,
  );
  await wait(
    'document.querySelector("dialog[open] pre code")?.textContent.includes("Remote preview verified")',
    "HTTP HTML text preview",
  );
  await evaluate(
    `document.querySelector('dialog[open] button[aria-label="Close media preview"]').click()`,
  );
  await wait('!!document.querySelector("audio[src]")', "HTTP audio source");
  await evaluate('document.querySelector("audio").play()');
  await wait(
    'document.querySelector("audio").currentTime > 0',
    "HTTP audio playback",
  );
  await wait(
    `document.querySelector('[aria-label="remote-note.txt"] a')?.origin === ${JSON.stringify(fixture.storageOrigin)}`,
    "HTTP direct download link",
  );
  await downloadInPlace(
    '[aria-label="remote-note.txt"] a',
    "HTTP native download",
  );
  assert.deepEqual(
    await readFile(join(fixture.work, "downloads", "remote-note.txt")),
    fixture.noteBytes,
  );
  await evaluate(
    'const transfer = new DataTransfer(); transfer.items.add(new File(["Debug upload verified"], "debug-upload.txt", {type:"text/plain"})); const input = document.querySelector(".composer input[type=file]"); input.focus(); input.files = transfer.files; input.dispatchEvent(new Event("change", {bubbles:true}));',
  );
  await wait(
    'document.querySelector(".media-upload-status")?.textContent.includes("Attachment ready")',
    "HTTP attachment upload",
  );
  assert.equal(
    await evaluate(
      'document.activeElement === document.querySelector(".composer textarea")',
    ),
    true,
    "HTTP attachment upload focuses the message input",
  );
  await pressEnter();
  await wait(
    '[...document.querySelectorAll(".message-markdown a")].some(anchor => anchor.textContent === "debug-upload.txt")',
    "HTTP upload message",
  );
  await evaluate(`document.querySelector('[aria-label="Settings"]').click()`);
  await wait(
    `!!document.querySelector('[aria-label="Change avatar"]')`,
    "avatar settings",
  );
  await evaluate(
    `document.querySelector('[aria-label="Change avatar"]').click()`,
  );
  await wait('!!document.querySelector(".avatar-menu")', "avatar upload menu");
  await evaluate(
    `const avatarTransfer = new DataTransfer(); avatarTransfer.items.add(new File([Uint8Array.from(atob(${JSON.stringify(fixture.png.toString("base64"))}), c => c.charCodeAt(0))], "debug-avatar.png", {type:"image/png"})); const avatarInput = document.querySelector(".avatar-settings input[type=file]"); avatarInput.files = avatarTransfer.files; avatarInput.dispatchEvent(new Event("change", {bubbles:true}));`,
  );
  await wait(
    '[...document.querySelectorAll(".avatar-crop button")].some(button => button.textContent === "Confirm and upload" && !button.disabled)',
    "HTTP avatar crop",
  );
  await evaluate(
    '[...document.querySelectorAll(".avatar-crop button")].find(button => button.textContent === "Confirm and upload").click()',
  );
  await wait(
    'document.querySelector(".avatar-settings")?.textContent.includes("Avatar updated.")',
    "HTTP avatar allocation/PUT/completion without randomUUID",
  );
  await wait(
    '[...document.querySelectorAll(".account-avatar img")].some(image => !image.hidden && image.complete && image.naturalWidth === 1080)',
    "uploaded HTTP avatar displays",
  );
  assert.ok(
    fixture.apiRequests.some(
      (request) =>
        request.method === "POST" &&
        request.path === "/server/api/avatars/uploads",
    ),
  );
  assert.ok(
    fixture.storageRequests.filter((request) => request.method === "PUT")
      .length >= 2,
  );
  assert.ok(
    fixture.storageRequests.every((request) => !request.cookie),
    "storage never receives chat cookies",
  );
  console.log(
    "PASS real non-loopback HTTP debug: login, WS, images, avatars, HTML, audio, downloads, attachment upload and avatar crop/upload without secure-context APIs",
  );
}
