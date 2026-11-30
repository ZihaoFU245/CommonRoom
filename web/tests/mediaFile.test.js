import assert from "node:assert/strict";
import test from "node:test";
import {
  mediaFileUrl,
  isFileLink,
  mediaDownloadUrl,
  mediaRequestUrl,
} from "../src/api/mediaFile.ts";
import { inlinePdf } from "../src/api/pdfPreview.ts";

test("managed file identity preserves API origin and deployment while excluding unrelated URLs", () => {
  const id = "d5cd8a44-d8b7-4c63-91fe-3cc63f106178";
  for (const base of [
    "https://ui.test/",
    "https://api.test/server/",
    "http://127.0.0.1:3000/chat/",
  ]) {
    for (const kind of ["media", "avatars"]) {
      const path = `api/${kind}/${id}/file`;
      const parsed = mediaFileUrl(`${path}?playback=1`, base);
      assert.equal(parsed.base, base);
      assert.equal(parsed.kind, kind);
      assert.equal(parsed.id, id);
      assert.equal(parsed.url.href, `${base}${path}?playback=1`);
    }
    assert.equal(
      isFileLink({ url: "http://storage.test/file" }, base),
      base.startsWith("http:"),
    );
  }
  for (const url of [
    "https://api.test/api/logout",
    "https://api.test/api/media/not-a-uuid/file",
    `https://api.test/api/media/${"-".repeat(36)}/file`,
    `https://user:pass@api.test/api/media/${id}/file`,
    `https://api.test/api/media/${id}/file#fragment`,
    `ftp://api.test/api/media/${id}/file`,
    "invalid",
  ])
    assert.equal(mediaFileUrl(url), null, url);
  for (const value of [
    null,
    [],
    {},
    { url: "not a URL" },
    { url: "https://user:pass@storage.test/file" },
  ]) {
    assert.equal(isFileLink(value, "https://api.test/"), false);
  }
});

test("download navigation uses the UI cache scope and cannot become an image or frame relay", () => {
  const file =
    "https://api.test/server/api/media/d5cd8a44-d8b7-4c63-91fe-3cc63f106178/file";
  const base = "https://ui.test/chat/";
  const url = mediaDownloadUrl(`${file}?retry=1`, base);
  assert.equal(new URL(url).pathname, "/chat/media-download");
  const request = {
    url,
    method: "GET",
    mode: "navigate",
    destination: "document",
  };
  assert.equal(mediaRequestUrl(request, base)?.href, `${file}?download=true`);
  const preview = mediaDownloadUrl(file, base, true);
  assert.equal(
    mediaRequestUrl({ ...request, url: preview }, base)?.href,
    `${file}?preview=pdf`,
  );
  assert.equal(
    mediaRequestUrl({ ...request, url: preview, destination: "iframe" }, base),
    null,
  );
  assert.equal(
    mediaRequestUrl({ ...request, url: `${file}?preview=pdf` }, base)?.href,
    file,
  );
  for (const change of [
    { destination: "image" },
    { destination: "iframe" },
    { destination: "" },
    { mode: "cors" },
    { method: "POST" },
  ]) {
    assert.equal(mediaRequestUrl({ ...request, ...change }, base), null);
  }
  for (const target of [
    file.replace("/media/", "/avatars/"),
    "https://api.test/api/logout",
    `https://user:pass@api.test${new URL(file).pathname}`,
  ]) {
    const route = new URL(url);
    route.searchParams.set("file", target);
    assert.equal(mediaRequestUrl({ ...request, url: route.href }, base), null);
  }
});

test("PDF previews accept recognized PDF bytes and reject other documents", async () => {
  const chunks = ["%P", "DF-1.7\n", "file content"];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  const pdf = await inlinePdf(
    new Response(body, {
      headers: { "Content-Type": "application/octet-stream" },
    }),
  );
  assert.equal(pdf.headers.get("Content-Type"), "application/pdf");
  assert.equal(pdf.headers.get("Content-Disposition"), "inline");
  assert.equal(await pdf.text(), chunks.join(""));
  const rejected = await inlinePdf(
    new Response("<h1>HTML attachment</h1>", {
      headers: { "Content-Type": "application/pdf" },
    }),
  );
  assert.equal(rejected.status, 415);
  assert.match(rejected.headers.get("Content-Type"), /^text\/plain/u);
});

test("rejecting a preview does not wait for the cache's stream branch", async () => {
  let source;
  const [preview, cache] = new ReadableStream({
    start(controller) {
      source = controller;
      controller.enqueue(new TextEncoder().encode("plain text"));
    },
  }).tee();
  let status;
  const result = inlinePdf(new Response(preview)).then((response) => {
    status = response.status;
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(status, 415);
  } finally {
    source.close();
    await cache.cancel();
    await result;
  }
});
