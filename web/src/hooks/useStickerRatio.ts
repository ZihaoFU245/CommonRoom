import { useState } from "preact/hooks";
import { serverBaseUrl } from "../api/server.ts";

// Layout hints only. Keep media authorization and bytes in the existing cache.
const ratios = new Map<string, number>();

export function useStickerRatio(
  mediaId: string,
  { localPreview = false, pending = false } = {},
) {
  const key = `${serverBaseUrl()}:${mediaId}`;
  const [ratio, setRatio] = useState(() =>
    localPreview ? 1 : (ratios.get(key) ?? 1),
  );

  function measure(width: number, height: number) {
    if (width <= 0 || height <= 0) return;
    const next = width / height;
    if (!pending) {
      ratios.delete(key);
      ratios.set(key, next);
      if (ratios.size > 256) {
        const oldest = ratios.keys().next().value;
        if (oldest !== undefined) ratios.delete(oldest);
      }
    }
    setRatio(next);
  }

  return { ratio, measure };
}
