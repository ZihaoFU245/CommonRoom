import { useEffect, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { useSyncExternalStore } from "preact/compat";
import { api } from "../../api/client.ts";
import { errorMessage } from "../../api/protocol.ts";
import { promiseWithResolvers } from "../../api/promiseWithResolvers.ts";
import { requestAbort } from "../../api/requestAbort.ts";
import { registerMediaWorker } from "../../features/conversation/mediaController.ts";
import {
  queueAccountPreferenceSave,
  optimisticPreferences,
  subscribePreferences,
} from "../../features/preferences/account.ts";
import {
  globalNotificationFilter,
  notificationDefaultOptions,
  notificationScopes,
  type NotificationScopes,
} from "../../features/preferences/notificationDefaults.ts";
import { NotificationRules } from "./NotificationRules.tsx";
import { ScopePicker } from "./ScopePicker.tsx";
import { ResetDefaultsDialog } from "../ResetDefaultsDialog.tsx";

interface PushState {
  key: Uint8Array<ArrayBuffer> | null;
  manager: PushManager | null;
  installed: boolean;
  matches: boolean;
  subscription: PushSubscription | null;
}

async function readDeviceSubscription(signal: AbortSignal) {
  if (!window.isSecureContext) return { manager: null, subscription: null };

  // Push uses the active registration. Media requests also need a controller handshake.
  const deadline = requestAbort(15000, signal);
  const { promise: cancelled, reject } = promiseWithResolvers<never>();
  const abort = () => reject(deadline.signal.reason);
  deadline.signal.addEventListener("abort", abort, { once: true });
  try {
    deadline.signal.throwIfAborted();
    return await Promise.race([
      cancelled,
      (async () => {
        const service = navigator.serviceWorker;
        const declared = (window as Window & { pushManager?: PushManager })
          .pushManager;
        if (declared) {
          // Prefer an existing worker subscription, including on subpath installs.
          const current = await service
            ?.getRegistration()
            .catch(() => undefined);
          const manager = current?.active && current.pushManager;
          const subscription = await manager?.getSubscription();
          return subscription && manager
            ? { manager, subscription }
            : {
                manager: declared,
                subscription: await declared.getSubscription(),
              };
        }
        if (!service) return { manager: null, subscription: null };
        const registration = await Promise.resolve()
          .then(registerMediaWorker)
          .catch((cause: unknown) => {
            throw new Error(
              `The notification worker could not register. ${errorMessage(cause)}`,
              { cause },
            );
          });
        deadline.signal.throwIfAborted();
        await waitForActivation(registration, deadline.signal);
        deadline.signal.throwIfAborted();
        const manager = registration.pushManager ?? null;
        return {
          manager,
          subscription: (await manager?.getSubscription()) ?? null,
        };
      })(),
    ]);
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted)
      throw new Error(
        "The notification worker did not become ready. Reload or retry.",
        { cause: error },
      );
    throw error;
  } finally {
    deadline.signal.removeEventListener("abort", abort);
    deadline.dispose();
  }
}

function waitForActivation(
  registration: ServiceWorkerRegistration,
  signal: AbortSignal,
) {
  const worker =
    registration.active ?? registration.waiting ?? registration.installing;
  if (!worker) throw new Error("The notification worker could not start.");
  if (worker.state === "activated") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    function finish(error?: Error) {
      worker?.removeEventListener("statechange", change);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    }
    function change() {
      if (worker?.state === "activated") finish();
      else if (worker?.state === "redundant")
        finish(
          new Error(
            "The notification worker failed to activate. Reload or retry.",
          ),
        );
    }
    function abort() {
      finish(new Error("The notification worker did not become ready."));
    }
    worker.addEventListener("statechange", change);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else change();
  });
}

async function subscriptionMatches(
  subscription: PushSubscription | null,
  fingerprint: string | null | undefined,
) {
  if (!subscription || fingerprint === null) return false;
  if (fingerprint === undefined) return true;
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) return false;
  const bytes = new TextEncoder().encode(
    [endpoint, keys.p256dh, keys.auth].join("\0"),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return (
    btoa(String.fromCharCode(...digest))
      .replace(/\+/gu, "-")
      .replace(/\//gu, "_")
      .replace(/=+$/u, "") === fingerprint
  );
}

function matchesKey(
  subscription: PushSubscription,
  key: Uint8Array<ArrayBuffer> | null,
) {
  const previous = subscription.options.applicationServerKey;
  if (!previous || !key || previous.byteLength !== key.byteLength) return false;
  return new Uint8Array(previous).every((value, index) => value === key[index]);
}

const emptyPreferences = {};
const globalScope = { id: null, label: "Global", direct: false };
type NotificationScope = ReturnType<typeof notificationScopes>[number];

export function NotificationDefaults({
  context,
  fixedScope,
  resetDialog,
  users = [],
}: {
  context: NotificationScopes;
  fixedScope?: NotificationScope;
  resetDialog?: RefObject<HTMLDialogElement>;
  users?: string[];
}) {
  const effective = useSyncExternalStore(subscribePreferences, () =>
    optimisticPreferences(context.preferences ?? emptyPreferences),
  );
  const [selected, selectScope] = useState<string | null>(null);
  const [error, setError] = useState("");
  const scopes = fixedScope
    ? []
    : [globalScope, ...notificationScopes(context)];
  const scope =
    fixedScope ?? scopes.find(({ id }) => id === selected) ?? globalScope;
  const customKey = `notification.${scope.id}`;
  const customScope = scope.id !== null && effective[customKey] != null;
  const customGlobal = effective[globalNotificationFilter] != null;
  const overrides =
    scope.id === null
      ? []
      : notificationDefaultOptions
          .map(({ key }) => `${key}.${scope.id}`)
          .filter((key) => effective[key] != null);
  const options = notificationDefaultOptions.filter(
    ({ key }) =>
      scope.id === null ||
      (scope.direct
        ? key !== "notification_default_mentions_all"
        : key !== "notification_default_direct"),
  );

  function save(values: Record<string, string | null>) {
    setError("");
    queueAccountPreferenceSave(values, api.preferences).catch(
      (cause: unknown) => setError(errorMessage(cause)),
    );
  }

  function reset(keys: string[]) {
    if (keys.length) save(Object.fromEntries(keys.map((key) => [key, null])));
  }

  return (
    <>
      {!fixedScope && (
        <>
          <h3>Notification filters</h3>
          <div class="name-color-setting name-color-scope profile-notification-scope">
            <span id="notification-scope-label">Scope</span>
            <ScopePicker
              id="notification-scope"
              label="Notification scope"
              labelId="notification-scope-label"
              scopes={scopes}
              selected={scope}
              saving={false}
              onChoose={(id) => {
                setError("");
                selectScope(id);
              }}
            />
          </div>
        </>
      )}
      {(!fixedScope || (!customScope && customGlobal)) && (
        <p class="account-summary">
          {customScope || customGlobal ? (
            <>
              A custom {customScope ? "conversation" : "global"} filter applies.
              Clear it with{" "}
              <code>
                /notifications filter default{" "}
                {customScope ? (fixedScope ? "here" : scope.label) : "global"}
              </code>{" "}
              to use these defaults.
            </>
          ) : scope.id === null ? (
            "Global defaults apply to conversations that inherit them."
          ) : overrides.length ? (
            "Changed options apply to this conversation. Other options follow Global."
          ) : (
            "This conversation follows Global until you change an option."
          )}
        </p>
      )}
      {options.map(({ key, label }) => {
        const setting = scope.id === null ? key : `${key}.${scope.id}`;
        const checked = (effective[setting] ?? effective[key]) !== "false";
        const id = `${fixedScope ? "conversation" : "settings"}-${key}`;
        return (
          <label
            class={`conversation-notification-row${fixedScope ? "" : " profile-toggle-row"}`}
            for={id}
            key={key}
          >
            <span>{label}</span>
            <input
              id={id}
              type="checkbox"
              checked={checked}
              disabled={customScope || customGlobal}
              onChange={(event) => {
                save({ [setting]: String(event.currentTarget.checked) });
              }}
            />
          </label>
        );
      })}
      {!fixedScope && overrides.length > 0 && (
        <button
          type="button"
          class="displayname-record-remove notification-restore"
          onClick={() => reset(overrides)}
        >
          Use global defaults
        </button>
      )}
      {fixedScope && (
        <NotificationRules
          value={effective[customKey]}
          users={users}
          onSave={(value) =>
            queueAccountPreferenceSave({ [customKey]: value }, api.preferences)
          }
        />
      )}
      {resetDialog && (
        <ResetDefaultsDialog
          dialog={resetDialog}
          description="This clears this conversation’s custom filters and settings. It will follow your global notification settings."
          onConfirm={() => reset([...overrides, customKey])}
        />
      )}
      {error && (
        <p class="account-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export function NotificationSettings({
  context,
}: {
  context: NotificationScopes;
}) {
  const [state, setState] = useState<PushState>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"install" | "uninstall">();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const config = await api.pushSettings(controller.signal);
      const device =
        config.public_key || config.installed
          ? await readDeviceSubscription(controller.signal)
          : { manager: null, subscription: null };
      const matches = await subscriptionMatches(
        device.subscription,
        config.subscription_id,
      );
      if (!controller.signal.aborted)
        setState({
          key: config.public_key
            ? Uint8Array.from(
                atob(config.public_key.replace(/-/gu, "+").replace(/_/gu, "/")),
                (byte) => byte.charCodeAt(0),
              )
            : null,
          ...device,
          installed: config.installed,
          matches,
        });
    }
    load().catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [retry]);

  async function install() {
    if (!state?.manager || !state.key || incompatible || busy) return;
    setBusy("install");
    setError("");
    try {
      // Safari requires subscribe() to run directly from the Install click.
      const subscription =
        state.subscription ??
        (await state.manager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: state.key,
        }));
      setState({ ...state, subscription });
      await api.installPush(subscription.toJSON());
      setState({ ...state, installed: true, matches: true, subscription });
    } finally {
      setBusy(undefined);
    }
  }

  async function uninstall() {
    if (!state || busy) return;
    setBusy("uninstall");
    setError("");
    try {
      if (state.installed) await api.uninstallPush();
      setState({ ...state, installed: false });
      const subscription = await state.manager?.getSubscription();
      if (subscription && !(await subscription.unsubscribe())) {
        const remaining = await state.manager?.getSubscription();
        if (remaining)
          throw new Error(
            "Could not remove the browser subscription. Try again.",
          );
      }
      setState({
        ...state,
        installed: false,
        matches: false,
        subscription: null,
      });
    } finally {
      setBusy(undefined);
    }
  }

  const incompatible = state?.subscription
    ? !!state.key && !matchesKey(state.subscription, state.key)
    : false;
  const reattach =
    state?.subscription &&
    state.key &&
    !incompatible &&
    (!state.installed || !state.matches);
  const remove =
    busy === "uninstall" ||
    incompatible ||
    (state?.installed && state.matches) ||
    (!!state &&
      (!state.key || !state.manager) &&
      (state.installed || !!state.subscription));
  const loadFailed = !state && !!error;
  const issue =
    error ||
    (incompatible
      ? "Uninstall the previous subscription, then install again."
      : reattach
        ? "Enable your existing browser subscription for this session."
        : state && !state.key
          ? "Background notifications are disabled on this server."
          : state && !state.manager
            ? "On iPhone or iPad, use Safari’s Share menu to add CommonRoom to the Home Screen as a web app. Open it from the Home Screen, then return here to enable notifications."
            : "");
  return (
    <>
      <div class="notification-device">
        <strong>Background notifications</strong>
        <button
          type="button"
          class={`notification-device-action ${remove ? "account-setting-action" : "primary"}`}
          aria-busy={!!busy || (!state && !error)}
          disabled={
            !!busy ||
            (!remove && !loadFailed && (!state?.key || !state.manager))
          }
          onClick={() => {
            if (loadFailed) {
              setError("");
              setRetry((attempt) => attempt + 1);
              return;
            }
            (remove ? uninstall() : install()).catch((cause: unknown) =>
              setError(errorMessage(cause)),
            );
          }}
        >
          {remove
            ? "Uninstall"
            : loadFailed
              ? "Retry"
              : reattach
                ? "Enable"
                : "Install"}
        </button>
        <p class="account-summary">
          Receive notifications while CommonRoom is in the background. Re-enable
          them after your session expires.
        </p>
      </div>
      {issue && (
        <p role="status" class="account-summary">
          {issue}
        </p>
      )}
      <NotificationDefaults context={context} />
    </>
  );
}
