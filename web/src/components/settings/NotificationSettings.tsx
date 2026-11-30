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
  subscription: PushSubscription | null;
}

async function readDeviceSubscription(signal: AbortSignal) {
  if (!window.isSecureContext || !navigator.serviceWorker)
    return { manager: null, subscription: null };

  // Push uses the active registration. Media requests also need a controller handshake.
  const deadline = requestAbort(15000, signal);
  const { promise: cancelled, reject } = promiseWithResolvers<never>();
  const abort = () => reject(deadline.signal.reason);
  deadline.signal.addEventListener("abort", abort, { once: true });
  try {
    deadline.signal.throwIfAborted();
    return await Promise.race([
      cancelled,
      registerMediaWorker().then(async (registration) => {
        deadline.signal.throwIfAborted();
        const active = registration.active
          ? registration
          : await navigator.serviceWorker.ready;
        deadline.signal.throwIfAborted();
        const manager = active.pushManager ?? null;
        return {
          manager,
          subscription: (await manager?.getSubscription()) ?? null,
        };
      }),
    ]);
  } finally {
    deadline.signal.removeEventListener("abort", abort);
    deadline.dispose();
  }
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
          <div class="name-color-setting name-color-scope">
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
            class={
              fixedScope
                ? "conversation-notification-row"
                : "security-choice notification-choice"
            }
            for={id}
            key={key}
          >
            {fixedScope && <span>{label}</span>}
            <input
              id={id}
              type="checkbox"
              checked={checked}
              disabled={customScope || customGlobal}
              onChange={(event) => {
                save({ [setting]: String(event.currentTarget.checked) });
              }}
            />
            {!fixedScope && <span>{label}</span>}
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
        });
    }
    load().catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [retry]);

  async function install() {
    if (!state?.manager || !state.key || state.subscription || busy) return;
    setBusy("install");
    setError("");
    try {
      // Safari requires subscribe() to run directly from the Install click.
      const subscription = await state.manager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: state.key,
      });
      setState({ ...state, subscription });
      await api.installPush(subscription.toJSON());
      setState({ ...state, installed: true, subscription });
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
      setState({ ...state, installed: false, subscription: null });
    } finally {
      setBusy(undefined);
    }
  }

  const incompatible = state?.subscription
    ? !!state.key && !matchesKey(state.subscription, state.key)
    : false;
  const repair =
    incompatible || (state && state.installed !== !!state.subscription);
  const remove =
    busy === "uninstall" || state?.installed || !!state?.subscription;
  const loadFailed = !state && !!error;
  const issue =
    error ||
    (repair
      ? "Uninstall the previous subscription, then install again."
      : state && !state.key
        ? "Background notifications are disabled on this server."
        : state && !state.manager
          ? "On iPhone or iPad, use Safari’s Share menu to add CommonRoom to the Home Screen as a web app. Open it from the Home Screen, then return here to enable notifications."
          : "");
  return (
    <>
      <div class="notification-device">
        <h3>Background notifications</h3>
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
          {remove ? "Uninstall" : loadFailed ? "Retry" : "Install"}
        </button>
        <p class="account-summary">Receives background notification pushes.</p>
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
