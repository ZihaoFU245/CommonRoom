import {
  readBackgroundPreferences,
  updateBackgroundPreferences,
  type BackgroundPreferences,
} from "../../api/offlineAccount.ts";
import { periodicTag, retryTag } from "../../backgroundSync.ts";

interface SyncRegistration extends ServiceWorkerRegistration {
  periodicSync?: {
    register(tag: string, options: { minInterval: number }): Promise<void>;
    getTags(): Promise<string[]>;
    unregister(tag: string): Promise<void>;
  };
  sync?: { register(tag: string): Promise<void> };
}

function scope() {
  return new URL("./", document.baseURI).href;
}

async function currentRegistration() {
  return navigator.serviceWorker?.getRegistration(scope()) as
    Promise<SyncRegistration | undefined> | undefined;
}

async function configurePeriodic(
  registration: SyncRegistration | undefined,
  state: BackgroundPreferences,
) {
  const periodic = registration?.periodicSync;
  if (!periodic) return false;
  try {
    if (state.updates || state.messages) {
      if (!(await periodic.getTags()).includes(periodicTag))
        await periodic.register(periodicTag, { minInterval: 30 * 60_000 });
      return true;
    }
    await periodic.unregister(periodicTag);
  } catch {
    // Registration depends on installation, power, and browser permission.
  }
  return false;
}

export function startDeviceBackground() {
  const service = navigator.serviceWorker;
  if (!service) return;
  let active = true;
  async function schedule() {
    const [registration, preferences] = await Promise.all([
      currentRegistration(),
      readBackgroundPreferences(scope()),
    ]);
    if (!active) return;
    if (navigator.onLine === false && preferences.messages)
      await registration?.sync?.register(retryTag).catch(() => {});
    await configurePeriodic(registration, preferences);
  }
  const run = () => {
    schedule().catch(() => {});
  };
  service.ready.then(run).catch(() => {});
  window.addEventListener("offline", run);
  return () => {
    active = false;
    window.removeEventListener("offline", run);
  };
}

export async function deviceBackground(patch?: Partial<BackgroundPreferences>) {
  const preferences = patch
    ? await updateBackgroundPreferences(scope(), patch)
    : await readBackgroundPreferences(scope());
  if (!preferences)
    throw new Error("Background preferences could not be saved.");
  const registration = await currentRegistration();
  const periodic = await configurePeriodic(registration, preferences);
  return {
    preferences,
    periodic,
    installRequired:
      Boolean(registration?.periodicSync) &&
      !window.matchMedia("(display-mode: standalone)").matches,
  };
}
