import { useEffect, useRef, useState } from "preact/hooks";
import { readStorage, writeStorage } from "../api/browserStorage.ts";
import { requestAbort } from "../api/requestAbort.ts";
import { fetchAppBuild } from "../api/appBuild.ts";
import { backgroundBuild } from "../api/offlineAccount.ts";

const checkInterval = 10 * 60 * 1000;

export function useAppUpdate() {
  const scope = new URL("./", document.baseURI).href;
  const key = `commonroom-dismissed-update:${scope}`;
  const [dismissed, setDismissed] = useState(() => readStorage(key));
  const [available, setAvailable] = useState<string>();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const target = useRef<ServiceWorker>();
  useEffect(() => {
    const service = navigator.serviceWorker;
    const loaded = document.querySelector<HTMLMetaElement>(
      'meta[name="commonroom-build"]',
    )?.content;
    if (!loaded || !service) return;
    const lifetime = new AbortController();
    let lastCheck = -Infinity;
    let pending = false;
    let deployed: string | undefined;
    function reconcile() {
      if (!deployed || lifetime.signal.aborted) return;
      const worker = service.controller;
      if (!worker) return;
      const version = deployed;
      const channel = new MessageChannel();
      const request = requestAbort(3000, lifetime.signal);
      const close = () => {
        channel.port1.close();
        request.dispose();
      };
      request.signal.addEventListener("abort", close, { once: true });
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
        close();
        if (
          deployed !== version ||
          service.controller !== worker ||
          lifetime.signal.aborted
        )
          return;
        if (data === version) {
          target.current = worker;
          setReady(true);
        }
      };
      try {
        worker.postMessage("commonroom-app:build", [channel.port2]);
      } catch {
        channel.port2.close();
        close();
      }
    }
    async function check() {
      if (pending || document.hidden || !navigator.onLine) return;
      if (Date.now() - lastCheck < checkInterval) return;
      lastCheck = Date.now();
      pending = true;
      const request = requestAbort(5000, lifetime.signal);
      try {
        const build = await fetchAppBuild(scope, request.signal);
        if (!build || lifetime.signal.aborted) return;
        const next = build === loaded ? undefined : build;
        if (deployed !== next) {
          deployed = next;
          target.current = undefined;
          setReady(false);
          setError("");
        }
        setAvailable(next);
        if (!next) return;
        reconcile();
        const registration = await service.getRegistration(scope);
        if (lifetime.signal.aborted || !registration) return;
        await registration.update();
      } catch {
        // Keep the installed version usable if the UI host is unreachable.
      } finally {
        request.dispose();
        pending = false;
      }
    }
    const refresh = () => {
      check().catch(() => {});
    };
    const online = () => {
      lastCheck = -Infinity;
      refresh();
    };
    const changedController = () => {
      if (target.current && target.current !== service.controller) {
        target.current = undefined;
        setReady(false);
      }
      service.controller?.postMessage({
        kind: "commonroom-app:client",
        build: loaded,
      });
      reconcile();
    };
    const timer = window.setInterval(refresh, checkInterval);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", online);
    service.addEventListener("controllerchange", changedController);
    changedController();
    backgroundBuild(scope)
      .then((receipt) => {
        if (
          !lifetime.signal.aborted &&
          !navigator.onLine &&
          receipt &&
          receipt.build !== loaded
        )
          setAvailable(receipt.build);
      })
      .catch(() => {});
    refresh();
    return () => {
      lifetime.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", online);
      service.removeEventListener("controllerchange", changedController);
    };
  }, [scope]);

  return {
    available: Boolean(available && available !== dismissed),
    ready,
    error,
    dismiss() {
      if (!available) return;
      writeStorage(key, available);
      setDismissed(available);
    },
    refresh(beforeReload?: () => boolean) {
      const worker = target.current;
      if (!worker || navigator.serviceWorker?.controller !== worker) return;
      setError("");
      if (beforeReload?.() === false) {
        setError(
          "The draft could not be saved for refresh. Copy it before reloading.",
        );
        return;
      }
      location.reload();
    },
  };
}
