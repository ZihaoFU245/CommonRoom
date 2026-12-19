import { markClientSignIn, recordClientMetric } from "../api/clientMetrics.ts";
import { metric } from "../api/clientMetricSchema.ts";
import { rememberServerUrl, serverBaseUrl } from "../api/server.ts";
import { loadInitialAccount } from "../api/bootstrap.ts";
import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusControl } from "../features/preferences/inputFocus.ts";
import type { Snapshot } from "../api/protocol.ts";
import { errorMessage } from "../api/protocol.ts";
import { ApiError, api } from "../api/client.ts";
import { Brand } from "./Brand.tsx";
import { Register } from "./Register.tsx";
import { LoginServerSettings } from "./LoginServerSettings.tsx";
import {
  deviceSignInChoice,
  rememberDeviceSignInChoice,
  saveDeviceSignInChoice,
} from "../features/preferences/deviceSignIn.ts";

export function Login({
  onLogin,
  initialError,
}: {
  onLogin: (account: Snapshot) => void;
  initialError: string;
}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState(initialError);
  const [busy, setBusy] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [registrationKey, setRegistrationKey] = useState(0);
  const [signedIn, setSignedIn] = useState<Snapshot>();
  const [durationError, setDurationError] = useState("");
  const [durationUnsupported, setDurationUnsupported] = useState(false);
  const usernameInput = useRef<HTMLInputElement>(null);
  const keepDialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!registering) focusControl(usernameInput.current);
  }, [registering]);
  useLayoutEffect(() => {
    if (signedIn && !keepDialog.current?.open) keepDialog.current?.showModal();
  }, [signedIn]);

  async function chooseDuration(keep: boolean) {
    if (!signedIn || busy) return;
    setBusy(true);
    const account = signedIn.account_access.id;
    try {
      if (keep || (durationError && !durationUnsupported))
        await saveDeviceSignInChoice(account, keep);
      else rememberDeviceSignInChoice(account, false);
      onLogin(signedIn);
    } catch (cause) {
      reportDurationError(cause);
      if (!keepDialog.current?.open) keepDialog.current?.showModal();
    } finally {
      setBusy(false);
    }
  }

  function reportDurationError(cause: unknown) {
    const unsupported = cause instanceof ApiError && cause.status === 405;
    setDurationUnsupported(unsupported);
    setDurationError(
      unsupported
        ? "This server does not support staying signed in. Choose No thanks to continue."
        : errorMessage(cause),
    );
  }

  function applyDuration(keep: boolean) {
    chooseDuration(keep).catch((cause: unknown) =>
      setDurationError(errorMessage(cause)),
    );
  }

  async function submit(event: JSX.TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setRegistered(false);
    setError("");
    try {
      const server = serverBaseUrl();
      markClientSignIn(server);
      await api.login(username, password);
      rememberServerUrl(server);
      setPassword("");
      let snapshot;
      try {
        snapshot = await loadInitialAccount();
      } catch (error) {
        recordClientMetric(metric.bootstrapError);
        throw error;
      }
      const account = snapshot.account_access.id;
      const choice = deviceSignInChoice(account);
      if (choice === undefined) {
        setSignedIn(snapshot);
        return;
      }
      if (choice) {
        try {
          await saveDeviceSignInChoice(account, true);
        } catch (cause) {
          reportDurationError(cause);
          setSignedIn(snapshot);
          return;
        }
      }
      onLogin(snapshot);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main class="login-page">
      <div class="login-top">
        <Brand />
      </div>
      {registering ? (
        <Register
          key={registrationKey}
          busy={busy}
          onBusy={setBusy}
          onCancel={() => setRegistering(false)}
          onRegistered={(name) => {
            setUsername(name);
            setRegistered(true);
            setRegistering(false);
          }}
        />
      ) : (
        <section class="login-card">
          <h1>Sign in.</h1>
          <form
            onSubmit={(event) => {
              submit(event).catch((error: unknown) =>
                setError(errorMessage(error)),
              );
            }}
          >
            <label for="username">Username</label>
            <input
              id="username"
              autoComplete="username"
              ref={usernameInput}
              maxLength={64}
              value={username}
              onInput={(e) => setUsername(e.currentTarget.value)}
              required
              placeholder="Your username"
            />
            <label for="password">Password</label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              maxLength={128}
              value={password}
              onInput={(e) => setPassword(e.currentTarget.value)}
              required
              placeholder="Your password"
            />
            {registered && (
              <p role="status">Account created. You can now sign in.</p>
            )}
            {error && (
              <div class="form-error" role="alert">
                {error}
              </div>
            )}
            <button class="primary" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
              <span aria-hidden="true">↗</span>
            </button>
            <button
              class="login-switch"
              type="button"
              disabled={busy}
              onClick={() => {
                setPassword("");
                setError("");
                setRegistered(false);
                setRegistering(true);
              }}
            >
              Register
            </button>
          </form>
        </section>
      )}
      <LoginServerSettings
        disabled={busy || !!signedIn}
        onSave={() => {
          setPassword("");
          setError("");
          setRegistered(false);
          setRegistrationKey((key) => key + 1);
        }}
      />
      {signedIn && (
        <dialog
          ref={keepDialog}
          class="device-sign-in-dialog"
          aria-labelledby="device-sign-in-title"
          aria-describedby="device-sign-in-detail"
          onCancel={(event) => {
            if (busy) event.preventDefault();
          }}
          onClose={() => {
            if (!busy) applyDuration(false);
          }}
        >
          <h1 id="device-sign-in-title">Keep logged in on this device?</h1>
          <p id="device-sign-in-detail">Stay signed in until you sign out.</p>
          {durationError && (
            <p class="form-error" role="alert">
              {durationError}
            </p>
          )}
          <div class="device-sign-in-actions">
            <button
              type="button"
              disabled={busy}
              autoFocus
              onClick={() => applyDuration(false)}
            >
              No thanks
            </button>
            <button
              type="button"
              class="primary"
              disabled={busy || durationUnsupported}
              onClick={() => applyDuration(true)}
            >
              Keep logged in
            </button>
          </div>
        </dialog>
      )}
    </main>
  );
}
