import { serverBaseUrl } from "./server.ts";
import { requestAbort } from "./requestAbort.ts";
import { isFileLink, mediaFilePath, mediaFileUrl } from "./mediaFile.ts";
export interface UploadTicket {
  media_id: string;
  upload: {
    method: "PUT";
    url: string;
    headers: Record<string, string> & {
      "Content-Type": "application/octet-stream";
    };
    expires_in: number;
  };
}
export interface CompletedMedia {
  media_id: string;
  path: string;
  filename: string;
  content_type: string;
  size: number;
}
export interface MediaInfo extends CompletedMedia {
  expires: number | null;
  expired: boolean;
  library?: boolean;
  saved?: boolean;
  unavailable?: boolean;
}
export function isMediaInfo(value: unknown): value is MediaInfo {
  return (
    isCompletedMedia(value) &&
    record(value) &&
    typeof value.expired === "boolean" &&
    (value.library === undefined || typeof value.library === "boolean") &&
    (value.saved === undefined || typeof value.saved === "boolean") &&
    (value.unavailable === undefined ||
      typeof value.unavailable === "boolean") &&
    (value.expires === null ||
      (typeof value.expires === "number" &&
        Number.isSafeInteger(value.expires) &&
        value.expires >= 0))
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function isUploadTicket(value: unknown): value is UploadTicket {
  if (
    !record(value) ||
    typeof value.media_id !== "string" ||
    !record(value.upload)
  )
    return false;
  const upload = value.upload;
  if (
    upload.method !== "PUT" ||
    typeof upload.url !== "string" ||
    !record(upload.headers) ||
    upload.headers["Content-Type"] !== "application/octet-stream" ||
    typeof upload.expires_in !== "number" ||
    !Number.isSafeInteger(upload.expires_in) ||
    upload.expires_in <= 0 ||
    upload.expires_in > 604800
  )
    return false;
  if (
    Object.entries(upload.headers).some(
      ([key, value]) =>
        typeof value !== "string" ||
        (key !== "Content-Type" &&
          (!/^x-amz-meta-client-(filename|content-type|label|client)$/u.test(
            key,
          ) ||
            value.length < 1 ||
            value.length > 256 ||
            /[^\x20-\x7e]/u.test(value))),
    )
  )
    return false;
  return isFileLink(upload, serverBaseUrl());
}
export function mediaPath(path: unknown): { id: string; path: string } | null {
  if (typeof path !== "string") return null;
  const parsed = mediaFilePath(path);
  return parsed?.kind === "media" ? { id: parsed.id, path } : null;
}
export function isCompletedMedia(value: unknown): value is CompletedMedia {
  return (
    record(value) &&
    typeof value.media_id === "string" &&
    typeof value.path === "string" &&
    mediaPath(value.path)?.id === value.media_id &&
    typeof value.filename === "string" &&
    typeof value.content_type === "string" &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size > 0
  );
}
export function mediaMarkdown(
  media: CompletedMedia,
  base: string,
): string | null {
  let url: URL;
  try {
    url = new URL(media.path, base);
    if (
      url.origin !== new URL(base).origin ||
      mediaPath(media.path)?.id !== media.media_id
    )
      return null;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return null;
  }
  const label = media.filename.replace(/[\\[\]<>\r\n]/gu, "_");
  const kind = attachmentKind(media.content_type);
  const image = media.content_type.startsWith("image/") && kind !== "svg";
  return `${image ? "!" : ""}[${label}](${url.pathname}${kind ? ` "media:${kind}"` : ""})`;
}

export function uploadFile(
  ticket: UploadTicket,
  file: File,
  signal: AbortSignal,
  progress?: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    xhr.open("PUT", ticket.upload.url);
    // URL expiry limits when PUT may start, not the transfer's duration.
    xhr.timeout = 15 * 60 * 1000;
    xhr.withCredentials = false;
    for (const [name, value] of Object.entries(ticket.upload.headers))
      xhr.setRequestHeader(name, value);
    let previousPercent = -1;
    let previousTime = 0;
    if (progress)
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || event.total <= 0) return;
        const percent = Math.round((event.loaded * 100) / event.total);
        const time = performance.now();
        if (
          percent === previousPercent ||
          (previousPercent >= 0 && percent < 100 && time - previousTime < 100)
        )
          return;
        previousPercent = percent;
        previousTime = time;
        progress(percent);
      };
    xhr.onload = () =>
      finish(
        xhr.status >= 200 && xhr.status < 300
          ? undefined
          : new Error(
              xhr.status === 413
                ? "This file is too large. Choose a smaller file."
                : "Couldn't upload this file. Please try again.",
            ),
      );
    xhr.onerror = () =>
      finish(
        new Error(
          "Couldn't upload this file. Check your connection and try again.",
        ),
      );
    xhr.ontimeout = () =>
      finish(new Error("The upload took too long. Please try again."));
    xhr.onabort = () =>
      finish(new DOMException("Upload cancelled.", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted)
      finish(new DOMException("Upload cancelled.", "AbortError"));
    else xhr.send(file);
  });
}

export function isMediaConfig(
  value: unknown,
): value is { enabled: boolean; max_size: number } {
  return (
    record(value) &&
    typeof value.enabled === "boolean" &&
    typeof value.max_size === "number" &&
    Number.isSafeInteger(value.max_size) &&
    value.max_size > 0
  );
}

export type AttachmentKind = "audio" | "video" | "html" | "svg";
export function attachmentKind(type: string): AttachmentKind | null {
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("video/")) return "video";
  if (type === "text/html") return "html";
  if (type === "image/svg+xml") return "svg";
  return null;
}
// A Markdown title is a display hint only; verify server metadata before loading.
export function attachmentLink(href: string, title: string, base: string) {
  const hint = title.startsWith("media:") ? title.slice(6) : "";
  const kind: AttachmentKind | null =
    hint === "audio" || hint === "video" || hint === "html" || hint === "svg"
      ? hint
      : null;
  if (!kind) return null;
  const parsed = managedMediaLink(href, base);
  return parsed ? { ...parsed, kind } : null;
}

/** Only canonical attachment URLs belonging to this application. */
export function managedMediaLink(href: string, base: string) {
  const parsed = mediaFileUrl(href, base);
  return parsed?.kind === "media" &&
    parsed.base === new URL(base).href &&
    !parsed.url.search
    ? { id: parsed.id, path: parsed.url.pathname }
    : null;
}

export const previewLimit = 1024 * 1024;
// Read a bounded document only after a click, through the managed byte cache.
export function documentSource(
  path: string,
  signal: AbortSignal,
  resolvedUrl?: string,
): Promise<string> {
  return readDocumentSource(path, signal, resolvedUrl);
}

export async function hasAsciiAttachmentPrefix(
  path: string,
  resolvedUrl: string,
): Promise<boolean> {
  const prefix = await readDocumentSource(path, undefined, resolvedUrl, 4096);
  return /^[\t\n\r\f -~]+$/u.test(prefix);
}

async function readDocumentSource(
  path: string,
  signal: AbortSignal | undefined,
  resolvedUrl: string | undefined,
  prefixLimit?: number,
): Promise<string> {
  const base = serverBaseUrl();
  const file = mediaFileUrl(path, base);
  if (file?.kind !== "media" || file.base !== base)
    throw new Error("Invalid attachment URL.");
  // The file hook resolves an authorized signed URL when HTTP has no worker.
  const sourceUrl = resolvedUrl ? new URL(resolvedUrl, base) : file.url;
  if (!isFileLink({ url: sourceUrl.href }, base))
    throw new Error("Invalid attachment source URL.");
  const managed =
    sourceUrl.origin === file.url.origin &&
    sourceUrl.pathname === file.url.pathname;
  const cancellation = requestAbort(15000, signal);
  try {
    const response = await fetch(sourceUrl, {
      credentials: managed ? "include" : "omit",
      cache: "no-store",
      ...(prefixLimit
        ? { headers: { Range: `bytes=0-${prefixLimit - 1}` } }
        : {}),
      signal: cancellation.signal,
    });
    if (!response.ok || !response.body)
      throw new Error("Unable to load preview.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: !prefixLimit });
    let size = 0;
    let source = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (prefixLimit && size + chunk.value.byteLength >= prefixLimit) {
          source += decoder.decode(chunk.value.subarray(0, prefixLimit - size));
          return source;
        }
        size += chunk.value.byteLength;
        if (size > previewLimit)
          throw new Error(
            "Preview is limited to 1 MiB. Download this file instead.",
          );
        source += decoder.decode(chunk.value, { stream: true });
      }
      return source + decoder.decode();
    } finally {
      await reader.cancel();
    }
  } finally {
    cancellation.dispose();
  }
}

// Keep complete Unicode code points and percent escapes within S3's hint limit.
// The 256-character budget applies to the encoded ASCII metadata header,
// so non-ASCII filenames intentionally consume more of the wire budget.
export function filenameHint(filename: string): string {
  let result = "";
  for (const point of filename) {
    const code = point.codePointAt(0) ?? 0;
    const encoded = encodeURIComponent(
      code >= 0xd800 && code <= 0xdfff ? "\ufffd" : point,
    );
    if (result.length + encoded.length > 256) break;
    result += encoded;
  }
  return result;
}
