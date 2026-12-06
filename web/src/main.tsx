import { stopClientMetrics, recordClientMetric } from "./api/clientMetrics.ts";
import { metric } from "./api/clientMetricSchema.ts";
import { disconnectPreferences } from "./features/preferences/account.ts";
import {
  connectAccountPreferences,
  loadInitialAccount,
} from "./api/bootstrap.ts";
import mediaWorkerUrl from "virtual:media-worker-url";
import { startMediaCache } from "./features/conversation/mediaController.ts";
import { render } from "preact";
import { lazy, Suspense } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Snapshot } from "./api/protocol.ts";
import { errorMessage } from "./api/protocol.ts";
import { api, isUnauthorized } from "./api/client.ts";
import { isNetworkFailure } from "./api/networkError.ts";
import {
  backgroundSessionEnded,
  clearOfflineAccount,
  readOfflineAccount,
  readOfflineSessionEnd,
} from "./api/offlineAccount.ts";
import { serverBaseUrl } from "./api/server.ts";
import { Login } from "./components/Login.tsx";
import { useTheme } from "./hooks/useTheme.ts";
import "./style.css";
import { AppErrorBoundary } from "./components/AppErrorBoundary.tsx";
import { useAppViewport } from "./hooks/useAppViewport.ts";
import { trackFocusInput } from "./features/preferences/inputFocus.ts";
import { useAppUpdate } from "./hooks/useAppUpdate.ts";
import { startDeviceBackground } from "./features/preferences/deviceBackground.ts";
import { useEvent } from "./hooks/useEvent.ts";

const Chat = lazy(() =>
  import("./components/Chat.tsx").then(({ Chat }) => ({ default: Chat })),
);

window.addEventListener("vite:preloadError", () => {
  if (!navigator.onLine) return;
  try {
    const key = `commonroom-chunk-reload:${location.pathname}:${import.meta.env.CHAT_COMMIT}`;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
    location.reload();
  } catch {
    // The error boundary still offers a manual reload.
  }
});

// Chrome on iOS can also expose WebKit CSS features.
if (
  CSS.supports("-webkit-touch-callout", "none") &&
  !/(?:CriOS|FxiOS|EdgiOS|OPiOS)\//u.test(navigator.userAgent) &&
  (/Version\/.*Safari\//u.test(navigator.userAgent) ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    matchMedia("(display-mode: standalone)").matches)
) {
  document.documentElement.dataset.iosSafari = "";
}

// Production HTTPS redirects and HSTS are configured by the serving proxy.
startMediaCache(new URL(mediaWorkerUrl, document.baseURI));
const root = document.getElementById("app");
if (!root) throw new Error("Missing application root.");
root.replaceChildren();
render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
  root,
);

// Keep short local restores from flashing a full-page loading message.
function StartupStatus() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 150);
    return () => clearTimeout(timer);
  }, []);
  return visible ? (
    <div class="loading" role="status">
      Opening CommonRoom…
    </div>
  ) : null;
}

function App() {
  useAppViewport();
  const appUpdate = useAppUpdate();
  useEffect(trackFocusInput, []);
  useEffect(startDeviceBackground, []);
  const appearance = useTheme();
  const [account, setAccount] = useState<Snapshot | null | undefined>(
    undefined,
  );
  const [initialError, setInitialError] = useState("");
  const [logoutReason, setLogoutReason] = useState<"remote" | "expired">();
  const [bootstrapError, setBootstrapError] = useState("");
  const [cached, setCached] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const accountId = account?.account_access.id;
  const endSession = useEvent((reason?: "remote" | "expired") => {
    stopClientMetrics();
    disconnectPreferences();
    setCached(false);
    setLogoutReason(reason);
    setAccount(null);
  });
  useEffect(() => {
    if (!accountId) return;
    let active = true;
    const server = serverBaseUrl();
    const check = () => {
      readOfflineSessionEnd(server, accountId)
        .then((reason) => {
          if (reason && active && serverBaseUrl() === server)
            endSession(reason);
        })
        .catch(console.error);
    };
    const receive = (event: MessageEvent<unknown>) => {
      if (event.data === backgroundSessionEnded) check();
    };
    navigator.serviceWorker?.addEventListener("message", receive);
    window.addEventListener("pageshow", check);
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      active = false;
      navigator.serviceWorker?.removeEventListener("message", receive);
      window.removeEventListener("pageshow", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [accountId, endSession]);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = () => {
      if (pending || document.hidden || !navigator.onLine) return;
      pending = true;
      api
        .refreshSession(accountId, controller.signal)
        .catch(() => {
          // The connection's normal authentication path handles revoked sessions.
        })
        .finally(() => {
          pending = false;
        });
    };
    refresh();
    const timer = setInterval(refresh, 60 * 60 * 1000);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [accountId]);
  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    const reattach = () => {
      if (!navigator.onLine) return;
      import("./features/preferences/devicePush.ts")
        .then(({ reattachDevicePush }) =>
          reattachDevicePush(accountId, controller.signal),
        )
        .catch(() => {
          // Settings can retry without interrupting sign-in.
        });
    };
    reattach();
    window.addEventListener("online", reattach);
    return () => {
      controller.abort();
      window.removeEventListener("online", reattach);
    };
  }, [accountId]);
  useEffect(() => {
    let active = true;
    const server = serverBaseUrl();
    const openSaved = async () => {
      const saved = await readOfflineAccount(server);
      if (!active || !saved) return false;
      await connectAccountPreferences(saved, true);
      if (!active) return false;
      setCached(true);
      setAccount(saved);
      return true;
    };
    const showSavedSignout = async () => {
      const ended = await readOfflineSessionEnd(server);
      if (!active || !ended) return false;
      endSession(ended);
      return true;
    };
    const open = async () => {
      if (await openSaved()) return;
      if (!active) return;
      if (!navigator.onLine && (await showSavedSignout())) return;
      if (!active) return;
      try {
        const snapshot = await loadInitialAccount();
        if (active) setAccount(snapshot);
      } catch (error) {
        if (isNetworkFailure(error)) {
          if (await showSavedSignout()) return;
          if (await openSaved()) return;
        }
        throw error;
      }
    };
    open()
      .catch(async (error: unknown) => {
        if (!active) return;
        if (isUnauthorized(error)) {
          await clearOfflineAccount(server);
          if (active) {
            if (error.code === "session_revoked") setLogoutReason("remote");
            setAccount(null);
          }
        } else {
          recordClientMetric(metric.bootstrapError);
          setBootstrapError(errorMessage(error));
        }
      })
      .catch((error: unknown) => {
        if (active) setBootstrapError(errorMessage(error));
      });
    return () => {
      active = false;
    };
  }, [attempt, endSession]);
  const loading = <StartupStatus />;
  if (bootstrapError)
    return (
      <div class="loading">
        <div>
          <p role="alert">{bootstrapError}</p>
          <button
            type="button"
            onClick={() => {
              setBootstrapError("");
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => {
              setInitialError(bootstrapError);
              setBootstrapError("");
              setAccount(null);
            }}
          >
            Sign in or change server
          </button>
        </div>
      </div>
    );
  if (account === undefined) return loading;
  return account ? (
    <Suspense fallback={loading}>
      <Chat
        initial={account}
        cached={cached}
        appUpdate={appUpdate}
        onLogout={endSession}
        appearance={appearance}
      />
    </Suspense>
  ) : (
    <>
      <Login initialError={initialError} onLogin={setAccount} />
      {logoutReason && (
        <SessionEnded
          reason={logoutReason}
          onClose={() => setLogoutReason(undefined)}
        />
      )}
    </>
  );
}

function SessionEnded({
  reason,
  onClose,
}: {
  reason: "remote" | "expired";
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      class="delete-confirmation"
      aria-labelledby="session-ended-title"
      aria-describedby="session-ended-message"
      onClose={onClose}
    >
      <h2 id="session-ended-title">Signed out</h2>
      <p id="session-ended-message">
        {reason === "remote"
          ? "This device was signed out from another device."
          : "Your session has ended. Please sign in again."}
      </p>
      <form method="dialog" class="delete-confirmation-actions">
        <button type="submit" autoFocus>
          OK
        </button>
      </form>
    </dialog>
  );
}
