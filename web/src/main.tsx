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
import { useEffect, useState } from "preact/hooks";
import type { Snapshot } from "./api/protocol.ts";
import { errorMessage } from "./api/protocol.ts";
import { api, isUnauthorized } from "./api/client.ts";
import { isNetworkFailure } from "./api/networkError.ts";
import {
  clearOfflineAccount,
  readOfflineAccount,
} from "./api/offlineAccount.ts";
import { serverBaseUrl } from "./api/server.ts";
import { Login } from "./components/Login.tsx";
import { useTheme } from "./hooks/useTheme.ts";
import "./style.css";
import { AppErrorBoundary } from "./components/AppErrorBoundary.tsx";
import { useAppViewport } from "./hooks/useAppViewport.ts";
import { trackFocusInput } from "./features/preferences/inputFocus.ts";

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
render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
  root,
);

function App() {
  useAppViewport();
  useEffect(trackFocusInput, []);
  const appearance = useTheme();
  const [account, setAccount] = useState<Snapshot | null | undefined>(
    undefined,
  );
  const [initialError, setInitialError] = useState("");
  const [bootstrapError, setBootstrapError] = useState("");
  const [cached, setCached] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const accountId = account?.account_access.id;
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
    loadInitialAccount()
      .then((snapshot) => {
        if (active) setAccount(snapshot);
      })
      .catch(async (error: unknown) => {
        if (isNetworkFailure(error)) {
          const snapshot = await readOfflineAccount(serverBaseUrl());
          if (!active) return;
          if (snapshot) {
            await connectAccountPreferences(snapshot, true);
            if (!active) return;
            setCached(true);
            setAccount(snapshot);
            return;
          }
        }
        if (!active) return;
        if (isUnauthorized(error)) {
          await clearOfflineAccount(serverBaseUrl());
          if (active) setAccount(null);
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
  }, [attempt]);
  const loading = <div class="loading">Opening Commonroom…</div>;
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
        onLogout={() => {
          stopClientMetrics();
          disconnectPreferences();
          setCached(false);
          setAccount(null);
        }}
        appearance={appearance}
      />
    </Suspense>
  ) : (
    <Login initialError={initialError} onLogin={setAccount} />
  );
}
