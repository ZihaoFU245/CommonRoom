import { useEffect, useState } from "preact/hooks";
import { readStorage, writeStorage } from "../api/browserStorage.ts";
import { api } from "../api/client.ts";
import { serverBaseUrl } from "../api/server.ts";

const checkInterval = 10 * 60 * 1000;

export function useAppUpdate(connected: boolean) {
  const [available, setAvailable] = useState<string>();
  const server = serverBaseUrl();
  const key = `commonroom-dismissed-update:${server}`;
  const [dismissed, setDismissed] = useState(() => readStorage(key));

  useEffect(() => {
    const loaded = document.querySelector<HTMLMetaElement>(
      'meta[name="commonroom-build"]',
    )?.content;
    // The fingerprint must describe the assets served to this document.
    if (
      !connected ||
      !loaded ||
      server !== new URL("./", document.baseURI).href
    )
      return;
    const lifetime = new AbortController();
    let inFlight = false;
    async function check() {
      if (inFlight || document.hidden || !navigator.onLine) return;
      inFlight = true;
      try {
        const { ui_build: deployed } = await api.version(lifetime.signal);
        if (deployed && !lifetime.signal.aborted)
          setAvailable(deployed !== loaded ? deployed : undefined);
      } catch {
        // A failed check leaves the last known update state available.
      } finally {
        inFlight = false;
      }
    }
    const refresh = () => {
      check().catch(() => {});
    };
    const timer = window.setInterval(refresh, checkInterval);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    refresh();
    return () => {
      lifetime.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
    };
  }, [connected, server]);

  return {
    available: Boolean(available),
    unread: Boolean(available && available !== dismissed),
    dismiss() {
      if (!available) return;
      writeStorage(key, available);
      setDismissed(available);
    },
  };
}
