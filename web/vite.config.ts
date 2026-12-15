import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { frameCsp } from "./src/features/conversation/framePolicy.ts";
import { presetPalettes } from "./src/features/preferences/presetPalettes.ts";
import { fileURLToPath } from "node:url";
import {
  build,
  defineConfig,
  transformWithEsbuild,
  type Plugin,
  type HttpProxy,
} from "vite";
import preact from "@preact/preset-vite";
// A browser may half-close TCP during logout/navigation while the server still
// has notifications queued. Stop the pipe before those writes reach a closed
// browser socket; actual connection errors still use Vite's normal reporting.
export function configureWebSocketProxy(proxy: HttpProxy.ProxyServer): void {
  proxy.on("proxyReqWs", (request, _incoming, client) => {
    request.once("upgrade", (_response, upstream) => {
      upstream.once("end", () => {
        client.unpipe(upstream);
        upstream.unpipe(client);
        client.end();
        upstream.destroy();
      });
      client.once("end", () => {
        upstream.unpipe(client);
        client.unpipe(upstream);
        upstream.destroy();
        client.destroy();
      });
      if (client.destroyed || client.readableEnded) upstream.destroy();
    });
  });
}

// Remote plain HTTP lacks Fetch Metadata, and same-origin GETs omit Origin.
// The explicitly configured debug proxy supplies it for its own host only.
export function debugReadOrigin(origin: string | undefined): Plugin {
  return {
    name: "debug-read-origin",
    configurePreviewServer(server) {
      if (!origin) return;
      const host = new URL(origin).host;
      server.middlewares.use((request, _response, next) => {
        if (
          request.method === "GET" &&
          request.url?.startsWith("/api/") &&
          request.headers.host === host &&
          request.headers.origin === undefined &&
          request.headers["sec-fetch-site"] === undefined
        )
          request.headers.origin = origin;
        next();
      });
    },
  };
}

// Expose the emitted module URL so failed imports can be retried with a fresh
// URL. Browsers cache rejected module loads; importing the same URL cannot retry.
function markdownRendererUrl(): Plugin {
  const id = "virtual:markdown-renderer-url";
  const resolved = "\0" + id;
  let development = false;
  return {
    name: "markdown-renderer-url",
    configResolved(config) {
      development = config.command === "serve";
    },
    resolveId(source) {
      return source === id ? resolved : null;
    },
    load(source) {
      if (source !== resolved) return null;
      if (development)
        return 'export default "/src/features/conversation/richMarkdown.ts";';
      const reference = this.emitFile({
        type: "chunk",
        preserveSignature: "strict",
        id: fileURLToPath(
          new URL(
            "./src/features/conversation/richMarkdown.ts",
            import.meta.url,
          ),
        ),
      });
      return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
    },
  };
}

// One self-contained, versioned resource: no JS/CSS subrequests in the sandbox.
function markdownFrame(): Plugin {
  const id = "virtual:markdown-frame-url";
  const resolved = "\0" + id;
  const path = fileURLToPath(
    new URL("./src/markdownFrame.ts", import.meta.url),
  );
  let development = false;
  let document = "";
  let version = "";
  return {
    name: "markdown-frame",
    async configResolved(config) {
      development = config.command === "serve";
      const result = await transformWithEsbuild(
        await readFile(path, "utf8"),
        path,
        { loader: "ts", minify: true, target: "es2022" },
      );
      document =
        '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' +
        frameCsp +
        '"><title>HTML preview</title></head><body><script>(()=>{' +
        result.code.replaceAll("</script", "<\\/script") +
        "})();</script></body></html>";
      version = createHash("sha256")
        .update(document)
        .digest("hex")
        .slice(0, 16);
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/markdown-frame.html") {
          next();
          return;
        }
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.setHeader(
          "Content-Security-Policy",
          frameCsp + "; frame-ancestors 'self'",
        );
        response.setHeader(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
        response.end(document);
      });
    },
    buildStart() {
      this.addWatchFile(path);
    },
    resolveId(source) {
      return source === id ? resolved : null;
    },
    load(source) {
      if (source !== resolved) return null;
      if (development)
        return `export default "/markdown-frame.html?v=${version}";`;
      const reference = this.emitFile({
        type: "asset",
        fileName: "markdown-frame.html",
        source: document,
      });
      return `export default import.meta.ROLLUP_FILE_URL_${reference} + "?v=${version}";`;
    },
  };
}

// The stable root URL permits an application-scoped service worker under any
// deployment base path. Vite emits its imports with the rest of the bundle.
function mediaWorker(): Plugin {
  const id = "virtual:media-worker-url";
  let development = false;
  return {
    name: "media-worker",
    configResolved(config) {
      development = config.command === "serve";
    },
    resolveId(source) {
      return source === id ? "\0" + id : null;
    },
    load(source) {
      if (source !== "\0" + id) return null;
      if (development) return 'export default "/media-cache.js";';
      const reference = this.emitFile({
        type: "chunk",
        fileName: "media-cache.js",
        id: fileURLToPath(new URL("./src/mediaWorker.ts", import.meta.url)),
      });
      return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const worker = bundle["media-cache.js"];
        if (worker?.type !== "chunk") return;
        const frame = bundle["markdown-frame.html"];
        const frameVersion =
          frame?.type === "asset"
            ? createHash("sha256")
                .update(frame.source)
                .digest("hex")
                .slice(0, 16)
            : undefined;
        const paths = Object.keys(bundle)
          .filter(
            (name) =>
              name.startsWith("assets/") ||
              /^appearance-[a-f0-9]+\.js$/u.test(name) ||
              name === "markdown-frame.html" ||
              name === "favicon.svg",
          )
          .map((name) =>
            name === "markdown-frame.html" && frameVersion
              ? `${name}?v=${frameVersion}`
              : name,
          )
          .concat(
            "commonroom.webmanifest",
            "assets/commonroom.svg",
            "assets/commonroom-192.png",
            "assets/commonroom-512.png",
          )
          .sort();
        const version = createHash("sha256")
          .update(worker.code)
          .update(JSON.stringify(paths))
          .update(JSON.stringify(bundle["index.html"] ?? null))
          .digest("hex")
          .slice(0, 20);
        const index = bundle["index.html"];
        if (index?.type === "asset" && typeof index.source === "string")
          index.source = index.source.replace(
            "</head>",
            `  <meta name="commonroom-build" content="${version}">\n  </head>`,
          );
        worker.code = `globalThis.__commonroomShell = ${JSON.stringify({ version, paths })};\n${worker.code}`;
        this.emitFile({
          type: "asset",
          fileName: "commonroom-build.json",
          source: JSON.stringify({ build: version }),
        });
      },
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== "/media-cache.js") {
          next();
          return;
        }
        response.setHeader("Content-Type", "text/javascript");
        response.setHeader("Cache-Control", "no-cache");
        response.end('import "/src/mediaWorker.ts";');
      });
    },
  };
}

// Every supported browser reads WOFF2. Strip KaTeX's duplicate font formats
// before Vite resolves the URLs and copies the files into the UI package.
function katexFonts(): Plugin {
  return {
    name: "katex-woff2",
    apply: "build",
    enforce: "pre",
    transform(css, id) {
      if (!id.endsWith("/katex/dist/katex.min.css")) return;
      return css.replace(
        /(url\(fonts\/KaTeX_[\w-]+\.woff2\) format\("woff2"\))(?:,url\(fonts\/KaTeX_[\w-]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\))+/gu,
        "$1",
      );
    },
  };
}

// A blocking, same-origin script applies the complete saved palette and fonts
// before CSS can paint. Bundle the same TypeScript implementation as the app.
function appearanceBoot(): Plugin {
  let source = "";
  let filename = "";
  return {
    name: "appearance-boot",
    enforce: "pre",
    transform(css, id) {
      if (!id.split("?")[0]?.endsWith("/src/style.css")) return;
      const presets = Object.entries(presetPalettes).map(([name, tokens]) => {
        const selector =
          name === "light" ? ":root" : `:root[data-theme="${name}"]`;
        const declarations = Object.entries(tokens)
          .map(([token, value]) => `  --${token}: ${value};`)
          .join("\n");
        return `${selector} {\n${declarations}\n}`;
      });
      return `${css}\n${presets.join("\n")}\n`;
    },
    async configResolved() {
      const result = await build({
        configFile: false,
        logLevel: "silent",
        build: {
          write: false,
          minify: true,
          target: "chrome114",
          lib: {
            entry: fileURLToPath(
              new URL("./src/appearanceBoot.ts", import.meta.url),
            ),
            name: "CommonroomAppearance",
            formats: ["iife"],
          },
        },
      });
      if ("on" in result) throw new Error("Unexpected appearance watcher.");
      const output = (Array.isArray(result) ? result[0] : result)?.output;
      const chunk = output?.find((item) => item.type === "chunk");
      if (!chunk || chunk.type !== "chunk")
        throw new Error("Missing appearance bootstrap.");
      source = chunk.code;
      filename = `appearance-${createHash("sha256").update(source).digest("hex").slice(0, 16)}.js`;
    },
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?")[0] !== `/${filename}`) return next();
        response.setHeader("Content-Type", "text/javascript");
        response.end(source);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: filename, source });
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        return html.replace(
          "<!-- appearance bootstrap -->",
          `<script src="./${filename}"></script>`,
        );
      },
    },
  };
}

// Build-only fallback: development HMR has its own inline bootstrap. Header
// policies still intersect this policy and can name exact storage origins.
const documentCsp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http: https:; media-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; frame-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'";
function documentPolicy(): Plugin {
  let policy = documentCsp;
  return {
    name: "document-policy",
    apply: "build",
    configResolved(config) {
      // Debug artifacts use local HTTP RustFS; release storage stays HTTPS-only.
      if (config.mode === "development")
        policy = documentCsp
          .replace(
            "connect-src 'self' https: wss:",
            "connect-src 'self' http: https: ws: wss:",
          )
          .replace(
            "media-src 'self' data: blob: https:",
            "media-src 'self' data: blob: http: https:",
          );
    },
    transformIndexHtml(html) {
      return html.replace(
        "content=\"frame-src 'self'\"",
        `content="${policy}"`,
      );
    },
  };
}

const packageInfo: unknown = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);
if (
  !packageInfo ||
  typeof packageInfo !== "object" ||
  !("version" in packageInfo) ||
  typeof packageInfo.version !== "string"
)
  throw new Error("Missing web package version.");
let commit = "unknown";
try {
  commit = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {
  // Source archives may be built without Git metadata.
}

export default defineConfig({
  define: {
    "import.meta.env.CHAT_VERSION": JSON.stringify(packageInfo.version),
    "import.meta.env.CHAT_COMMIT": JSON.stringify(commit),
  },
  base: "./",
  // Pin the supported Chrome floor while retaining the other Vite 7 targets.
  build: {
    target: ["chrome114", "edge107", "firefox104", "safari16"],
    cssTarget: ["chrome114", "edge107", "firefox104", "safari16"],
    rollupOptions: {
      output: {
        // Keep the legacy favicon redirect valid across deployments.
        assetFileNames: ({ names }) => {
          if (names.includes("favicon.svg")) return "favicon.svg";
          // Module workers need a JavaScript MIME type even on hosts without .mjs mappings.
          if (names.includes("pdf.worker.min.mjs"))
            return "assets/[name]-[hash].js";
          return "assets/[name]-[hash][extname]";
        },
      },
    },
  },
  plugins: [
    preact(),
    katexFonts(),
    appearanceBoot(),
    debugReadOrigin(process.env.CHAT_DEBUG_ORIGIN),
    documentPolicy(),
    markdownRendererUrl(),
    markdownFrame(),
    mediaWorker(),
  ],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "/ws": {
        target: "ws://127.0.0.1:3000",
        ws: true,
        configure: configureWebSocketProxy,
      },
    },
  },
});
