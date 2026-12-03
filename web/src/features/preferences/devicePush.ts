import {
  readStorage,
  readStorageJson,
  writeStorage,
} from "../../api/browserStorage.ts";
import { api } from "../../api/client.ts";
import { promiseWithResolvers } from "../../api/promiseWithResolvers.ts";
import { errorMessage } from "../../api/protocol.ts";
import { requestAbort } from "../../api/requestAbort.ts";
import { serverBaseUrl } from "../../api/server.ts";
import { registerMediaWorker } from "../conversation/mediaController.ts";

export async function readDeviceSubscription(signal: AbortSignal) {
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

async function subscriptionFingerprint(subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) return null;
  const bytes = new TextEncoder().encode(
    [endpoint, keys.p256dh, keys.auth].join("\0"),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...digest))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

export async function subscriptionMatches(
  subscription: PushSubscription | null,
  fingerprint: string | null | undefined,
) {
  if (!subscription || fingerprint === null) return false;
  return (
    fingerprint === undefined ||
    (await subscriptionFingerprint(subscription)) === fingerprint
  );
}

export function decodePushKey(key: string) {
  return Uint8Array.from(
    atob(key.replace(/-/gu, "+").replace(/_/gu, "/")),
    (byte) => byte.charCodeAt(0),
  );
}

export function matchesKey(
  subscription: PushSubscription,
  key: Uint8Array<ArrayBuffer> | null,
) {
  const previous = subscription.options.applicationServerKey;
  if (!previous || !key || previous.byteLength !== key.byteLength) return false;
  return new Uint8Array(previous).every((value, index) => value === key[index]);
}

function appScope() {
  return new URL(".", document.baseURI).href;
}

function optInKey() {
  return `commonroom-device-push:${JSON.stringify([appScope(), serverBaseUrl()])}`;
}

function withDevicePushLock<T>(task: () => Promise<T>) {
  return (
    navigator.locks?.request(`commonroom-device-push:${appScope()}`, task) ??
    task()
  );
}

export function installDevicePush(
  account: string,
  subscription: PushSubscription,
) {
  return withDevicePushLock(async () => {
    const key = optInKey();
    const fingerprint = await subscriptionFingerprint(subscription);
    await api.installPush(account, subscription.toJSON());
    if (fingerprint) writeStorage(key, JSON.stringify([account, fingerprint]));
  });
}

export function uninstallDevicePush(
  account: string,
  manager: PushManager | null,
  installed: boolean,
) {
  return withDevicePushLock(async () => {
    writeStorage(optInKey(), "");
    if (installed) await api.uninstallPush(account);
    const subscription = await manager?.getSubscription();
    if (
      subscription &&
      !(await subscription.unsubscribe()) &&
      (await manager?.getSubscription())
    )
      throw new Error("Could not remove the browser subscription. Try again.");
  });
}

export async function reattachDevicePush(account: string, signal: AbortSignal) {
  if (!window.isSecureContext) return;
  const key = optInKey();
  // Only an explicit Install can create this marker. An existing subscription
  // or granted browser permission alone is insufficient.
  const optIn = readStorageJson(key);
  if (
    !Array.isArray(optIn) ||
    optIn.length !== 2 ||
    optIn[0] !== account ||
    typeof optIn[1] !== "string"
  )
    return;
  const marker = JSON.stringify(optIn);
  await withDevicePushLock(async () => {
    signal.throwIfAborted();
    if (key !== optInKey() || readStorage(key) !== marker) return;
    const { subscription } = await readDeviceSubscription(signal);
    if (!subscription) return;
    const fingerprint = await subscriptionFingerprint(subscription);
    if (!fingerprint || fingerprint !== optIn[1]) return;
    const config = await api.pushSettings(signal);
    if (
      config.installed ||
      !config.public_key ||
      !matchesKey(subscription, decodePushKey(config.public_key)) ||
      key !== optInKey() ||
      readStorage(key) !== marker
    )
      return;
    await api.installPush(account, subscription.toJSON(), signal);
  });
}
