import { mediaFilePath } from "../../api/mediaFile.ts";
import { requestAbort } from "../../api/requestAbort.ts";
import type { MediaCache } from "../conversation/mediaCache.ts";

// Keep originals in the shared cache. Only the notification gets a small raster.
const maxBytes = 2 * 1024 * 1024;

export async function pushImage(
  id: unknown,
  server: () => Promise<string | undefined>,
  cache: MediaCache,
  keepAlive: (work: Promise<void>) => void,
) {
  if (
    typeof id !== "string" ||
    mediaFilePath(`/api/media/${id}/file`)?.id !== id
  )
    return;
  const path = `api/media/${id}/file`;
  const deadline = requestAbort(2500);
  const { signal } = deadline;
  async function load() {
    const base = await server();
    if (!base || signal.aborted) return;
    const url = new URL(path, base);
    const response = await cache.respond(
      new Request(url, { signal }),
      url,
      keepAlive,
      true,
      undefined,
      (info) =>
        info.size > 0 &&
        info.size <= maxBytes &&
        /^image\/(png|jpeg|gif|webp|avif)$/u.test(info.content_type),
    );
    if (response.status !== 200 || signal.aborted) {
      await response.body?.cancel();
      return;
    }
    const blob = await response.blob();
    if (blob.size > maxBytes || signal.aborted) return;
    const bitmap = await createImageBitmap(blob);
    try {
      if (signal.aborted) return;
      const scale = Math.min(1, 640 / bitmap.width, 360 / bitmap.height);
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      );
      const context = canvas.getContext("2d");
      if (!context) return;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const preview = await canvas.convertToBlob({ type: "image/png" });
      return await new Promise<string | undefined>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () =>
          resolve(
            typeof reader.result === "string" ? reader.result : undefined,
          );
        reader.readAsDataURL(preview);
      });
    } finally {
      bitmap.close();
    }
  }
  try {
    // Shared cache fills may outlive this notification's display deadline.
    return await Promise.race([
      load().catch(() => undefined),
      new Promise<undefined>((resolve) =>
        signal.addEventListener("abort", () => resolve(undefined), {
          once: true,
        }),
      ),
    ]);
  } catch {
    return undefined;
  } finally {
    deadline.dispose();
  }
}
