import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "preact/hooks" ||
      specifier.endsWith("attachment-expired.svg?no-inline")
    )
      return { url: "test:quote-ui", shortCircuit: true };
    if (specifier.endsWith("/hooks/useFileUrl.ts"))
      return { url: "test:quote-file-url", shortCircuit: true };
    if (specifier.endsWith("DisplayName.tsx"))
      return { url: "test:quote-display-name", shortCircuit: true };
    if (specifier.endsWith("NameColorContext.ts"))
      return { url: "test:quote-name-color", shortCircuit: true };
    if (specifier.endsWith("/api/server.ts"))
      return { url: "test:quote-server", shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url === "test:quote-ui")
      return {
        format: "module",
        shortCircuit: true,
        source: `
        export default "attachment-expired.svg";
        export const useState=()=>[globalThis.quoteFailed, value=>{globalThis.quoteFailed=value}];
      `,
      };
    if (url === "test:quote-file-url")
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const useFileUrl=(href,options)=>{globalThis.quoteRaster=options.image;return {url:href,error:globalThis.quoteError};};",
      };
    if (url === "test:quote-display-name")
      return {
        format: "module",
        shortCircuit: true,
        source: "export const DisplayName=()=>null;",
      };
    if (url === "test:quote-name-color")
      return {
        format: "module",
        shortCircuit: true,
        source: 'export const useNameColor=()=>"color";',
      };
    if (url === "test:quote-server")
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export const serverBaseUrl=()=>"https://chat.test/commonroom/";',
      };
    if (url.endsWith("/components/ReplyQuote.tsx"))
      return {
        format: "module",
        shortCircuit: true,
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
            jsxImportSource: "preact",
          },
        }).outputText,
      };
    return next(url, context);
  },
});
const { ReplyQuote } = await import("../src/components/ReplyQuote.tsx");
hooks.deregister();

const MEDIA_ID = "2b0f3c1a-1234-4abc-9def-0123456789ab";
const BASE = "https://chat.test/commonroom/";

function flatten(node) {
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (!node || typeof node !== "object") return [];
  return [node, ...flatten(node.props?.children)];
}

function quote(extra) {
  return { id: "m-1", from: "alice", text: "hello", sequence: 1, ...extra };
}

test("a quoted image renders a small non-interactive thumbnail", () => {
  const tree = ReplyQuote({
    quote: quote({ text: "", media_id: MEDIA_ID }),
    onJump: () => {},
    excerpt: { text: "x" },
  });
  const nodes = flatten(tree);
  const component = nodes.find((node) => typeof node.type === "function");
  assert.ok(component, "quote image component rendered");
  const content = flatten(component.type(component.props));
  const image = content.find((node) => node.type === "img");
  assert.ok(image, "quote image rendered an img");
  assert.equal(image.props.src, `${BASE}api/media/${MEDIA_ID}/file`);
  assert.equal(image.props.class, "reply-quote-image");
  assert.equal(image.props.alt, "");
  assert.equal(globalThis.quoteRaster, true);
  assert.equal(
    nodes.some((node) => node.props.dir === "auto"),
    false,
  );
  delete globalThis.quoteRaster;
});

test("SVG thumbnails use the transcript SVG loading path and keep only the caption", () => {
  const tree = ReplyQuote({
    quote: quote({ text: "Text", media_id: MEDIA_ID, media_svg: true }),
    onJump: () => {},
    excerpt: { text: "x" },
  });
  const nodes = flatten(tree);
  const component = nodes.find((node) => typeof node.type === "function");
  const content = flatten(component.type(component.props));
  assert.equal(globalThis.quoteRaster, false);
  delete globalThis.quoteRaster;
  assert.equal(
    content.find((node) => node.type === "img").props.src,
    BASE + "api/media/" + MEDIA_ID + "/file",
  );
  assert.equal(
    nodes.find((node) => node.props.dir === "auto").props.children,
    "Text",
  );
});

test("quotes without a valid media ID keep the text-only form", () => {
  for (const media_id of [
    undefined,
    "not-a-uuid",
    "",
    MEDIA_ID + "/../other",
    MEDIA_ID + "/extra",
  ]) {
    const nodes = flatten(
      ReplyQuote({
        quote: quote({ media_id }),
        onJump: () => {},
        excerpt: { text: "x" },
      }),
    );
    assert.equal(
      nodes.some((node) => typeof node.type === "function"),
      false,
    );
    assert.equal(
      nodes.some((node) => node.type === "img"),
      false,
    );
  }
});

test("failed downloads and invalid images retain text and use the expired attachment icon", () => {
  const tree = ReplyQuote({
    quote: quote({ media_id: MEDIA_ID }),
    onJump: () => {},
    excerpt: { text: "x" },
  });
  const nodes = flatten(tree);
  assert.ok(nodes.some((node) => node.props.children === "hello"));
  const component = nodes.find((node) => typeof node.type === "function");
  const image = () =>
    flatten(component.type(component.props)).find(
      (node) => node.type === "img",
    );
  try {
    image().props.onError();
    assert.equal(image().props.src, "attachment-expired.svg");
    globalThis.quoteFailed = false;
    globalThis.quoteError = "unavailable";
    assert.equal(image().props.src, "attachment-expired.svg");
  } finally {
    delete globalThis.quoteRaster;
    delete globalThis.quoteFailed;
    delete globalThis.quoteError;
  }
});
