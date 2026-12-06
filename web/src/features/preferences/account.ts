import { messagePreviewMin } from "./messagePreview.ts";
import { readStorageJson, writeStorage } from "../../api/browserStorage.ts";
import { serverBaseUrl } from "../../api/server.ts";
import { defaultFonts, defaultTheme } from "./settings.ts";
import { defaultSeeds } from "./palette.ts";

export interface PreferenceState {
  values: Record<string, string>;
  sync: { instance: string; revision: number };
}
export function isPreferenceState(value: unknown): value is PreferenceState {
  if (
    typeof value !== "object" ||
    value === null ||
    !("values" in value) ||
    !("sync" in value)
  )
    return false;
  const sync = value.sync;
  return (
    typeof value.values === "object" &&
    value.values !== null &&
    !Array.isArray(value.values) &&
    Object.values(value.values).every(
      (item: unknown) => typeof item === "string",
    ) &&
    typeof sync === "object" &&
    sync !== null &&
    "instance" in sync &&
    typeof sync.instance === "string" &&
    "revision" in sync &&
    typeof sync.revision === "number" &&
    Number.isSafeInteger(sync.revision) &&
    sync.revision >= 0
  );
}

type Transport = (
  values: Record<string, string | null>,
  initialize: boolean,
) => Promise<PreferenceState>;
type PreferencePatch = Record<string, string | null>;
type PreferenceBatch = {
  patch: PreferencePatch;
  waiters: { resolve: () => void; reject: (cause: unknown) => void }[];
};
let generation = 0;
const listeners = new Set<() => void>();
let active:
  | {
      id: string;
      state: PreferenceState;
      pending: Record<string, string>;
      sending: Record<string, string>;
      transport: Transport;
      queuedSave?: PreferenceBatch;
      sendingSave?: PreferenceBatch;
      flushingSaves?: boolean;
      optimistic?: Record<string, string>;
      busy: boolean;
      error: string;
    }
  | undefined;

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notify(): void {
  for (const listener of listeners) listener();
}

export function preferenceValue(key: string, fallback: string): string {
  return (
    active?.pending[key] ??
    active?.sending[key] ??
    active?.state.values[key] ??
    fallback
  );
}
export function savedPreferences(
  fallback: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return active?.state.values ?? fallback;
}
/** Include edits waiting for transport so rapid actions use the latest choice. */
export function currentPreferences(
  fallback: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return active
    ? { ...active.state.values, ...active.sending, ...active.pending }
    : fallback;
}

export async function saveAccountPreferences(
  save: () => Promise<PreferenceState>,
): Promise<void> {
  const session = active;
  const result = await save();
  if (session && active === session) receivePreferences(result);
}
type PreferenceSession = NonNullable<typeof active>;

export function optimisticPreferences(
  fallback: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return active?.optimistic ?? savedPreferences(fallback);
}

function updateOptimistic(session: PreferenceSession) {
  const patches = [session.sendingSave?.patch, session.queuedSave?.patch];
  if (patches.every((patch) => !patch)) {
    delete session.optimistic;
    return;
  }
  const values = { ...session.state.values };
  for (const patch of patches)
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (value === null) delete values[key];
      else values[key] = value;
    }
  session.optimistic = values;
}

async function flushQueuedSaves(session: PreferenceSession) {
  if (session.flushingSaves) return;
  session.flushingSaves = true;
  try {
    while (active === session && session.queuedSave) {
      const batch = session.queuedSave;
      delete session.queuedSave;
      session.sendingSave = batch;
      try {
        const result = await session.transport(batch.patch, false);
        delete session.sendingSave;
        if (active === session) receivePreferences(result);
        for (const waiter of batch.waiters) waiter.resolve();
      } catch (cause) {
        for (const waiter of batch.waiters) waiter.reject(cause);
        if (session.sendingSave) {
          delete session.sendingSave;
          if (active === session) {
            updateOptimistic(session);
            notify();
          }
        }
      }
    }
  } finally {
    session.flushingSaves = false;
  }
}

/** Keep unsent changes together and preserve the order of acknowledged batches. */
export function queueAccountPreferenceSave(
  patch: PreferencePatch,
  fallback: Transport,
): Promise<void> {
  const session = active;
  if (!session) return saveAccountPreferences(() => fallback(patch, false));
  return new Promise((resolve, reject) => {
    const batch = (session.queuedSave ??= { patch: {}, waiters: [] });
    Object.assign(batch.patch, patch);
    batch.waiters.push({ resolve, reject });
    updateOptimistic(session);
    flushQueuedSaves(session).catch((cause: unknown) =>
      console.error("Preference queue failed", cause),
    );
    notify();
  });
}
export function preferenceError(): string {
  return active?.error ?? "";
}

function cacheKey(id: string): string {
  const deployment =
    typeof document === "undefined" ? "" : new URL(".", serverBaseUrl()).href;
  return `commonroom-preferences:${deployment}${id}`;
}
function cache(): void {
  if (!active) return;
  writeStorage(cacheKey(active.id), JSON.stringify(active.state));
}
export function receivePreferences(state: PreferenceState): void {
  if (!active) return;
  const previous = active.state.sync;
  if (
    state.sync.instance === previous.instance &&
    state.sync.revision < previous.revision
  ) {
    updateOptimistic(active);
    notify();
    return;
  }
  active.state = state;
  updateOptimistic(active);
  cache();
  notify();
}

export async function flushPreferences(): Promise<void> {
  const session = active;
  if (!session || session.busy || !Object.keys(session.pending).length) return;
  session.busy = true;
  const sent = session.pending;
  session.pending = {};
  session.sending = sent;
  try {
    // Only transport rejection restores the pending patch. A listener or cache
    // failure after acknowledgement must not resend an already committed write.
    const state = await session.transport(sent, false).catch(() => {
      if (active !== session) return undefined;
      session.pending = { ...sent, ...session.pending };
      session.sending = {};
      session.error = "Settings could not sync. Retrying when connected.";
      notify();
      return undefined;
    });
    if (!state || active !== session) return;
    session.sending = {};
    session.error = "";
    receivePreferences(state);
  } finally {
    session.busy = false;
  }
  if (active === session) await flushPreferences();
}
export function changePreference(key: string, value: string): void {
  if (!active || preferenceValue(key, "") === value) return;
  active.pending[key] = value;
  notify();
  // Coalesce slider/color input into one bounded patch.
  const session = active;
  setTimeout(() => {
    if (active === session)
      flushPreferences().catch((error: unknown) => {
        console.error("Preference update failed", error);
      });
  }, 150);
}

function defaultPreferences(): Record<string, string> {
  return {
    theme: defaultTheme,
    "palette.base": defaultSeeds.base,
    "palette.accent": defaultSeeds.accent,
    "font.chat": String(defaultFonts.chat),
    "font.ui": String(defaultFonts.ui),
    markdown: "true",
    latex: "false",
    name_colors: "true",
    message_bars: "true",
    message_bar_opacity: "50",
    message_preview_height: String(messagePreviewMin),
    name_borders: "false",
    allow_html: "false",
    external_avatars: "false",
  };
}

/** The server fills each missing key atomically; established values always win. */
export async function connectPreferences(
  id: string,
  transport: Transport,
  initial?: PreferenceState,
  background = false,
  seedMissing = true,
): Promise<PreferenceState> {
  disconnectPreferences();
  const attempt = generation;
  const local = defaultPreferences();
  const stored = readStorageJson(cacheKey(id));
  const cached = isPreferenceState(stored) ? stored : undefined;
  const cachedValues = cached?.values ?? stored;
  if (typeof cachedValues === "object" && cachedValues !== null) {
    for (const [key, value] of Object.entries(cachedValues)) {
      if (Object.hasOwn(local, key) && typeof value === "string")
        local[key] = value;
    }
  }
  // Keep initialization within the preference endpoint’s request budget.
  const seed = async (): Promise<PreferenceState> => {
    const entries = Object.entries(local);
    let result: PreferenceState | undefined;
    for (let offset = 0; offset < entries.length; offset += 32) {
      if (attempt !== generation)
        throw new Error("Settings session changed. Please sign in again.");
      result = await transport(
        Object.fromEntries(entries.slice(offset, offset + 32)),
        true,
      );
    }
    if (!result) throw new Error("Settings could not initialize.");
    return result;
  };
  const needsSeed =
    !initial ||
    (seedMissing &&
      Object.keys(local).some((key) => !Object.hasOwn(initial.values, key)));
  const seedInBackground = background && initial !== undefined && needsSeed;
  // An offline conversation snapshot and a preference acknowledgement can
  // be saved at different times. Restore the newer values for the same server.
  const newerCached =
    !seedMissing &&
    initial &&
    cached?.sync.instance === initial.sync.instance &&
    cached.sync.revision > initial.sync.revision;
  const state = newerCached
    ? cached
    : initial && (!needsSeed || seedInBackground)
      ? initial
      : await seed();
  if (attempt !== generation)
    throw new Error("Settings session changed. Please sign in again.");
  active = {
    id,
    transport,
    state,
    pending: {},
    sending: {},
    busy: seedInBackground,
    error: "",
  };
  const session = active;
  cache();
  notify();
  if (seedInBackground) {
    void seed()
      .then(
        (seeded) => {
          if (active === session) receivePreferences(seeded);
        },
        () => {
          if (active !== session) return;
          session.error = "Settings could not initialize.";
          notify();
        },
      )
      .finally(() => {
        if (active !== session) return;
        session.busy = false;
        return flushPreferences();
      })
      .catch((error: unknown) =>
        console.error("Preference update failed", error),
      );
  }
  return state;
}
export function disconnectPreferences(): void {
  generation++;
  for (const waiter of active?.queuedSave?.waiters ?? []) waiter.resolve();
  if (active) delete active.queuedSave;
  active = undefined;
  notify();
}
