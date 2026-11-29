import { messagePreviewMin } from "./messagePreview.ts";
import {
  readStorage,
  readStorageJson,
  writeStorage,
} from "../../api/browserStorage.ts";
import { serverBaseUrl } from "../../api/server.ts";
import { loadFonts, loadSeeds, loadTheme } from "./settings.ts";
import {
  loadLatex,
  loadNameColors,
  loadMessageBars,
  loadMessageBarOpacity,
  loadNameBorders,
} from "./formatting.ts";
import { loadMarkdown } from "./markdown.ts";
import { loadMarkdownHtml } from "./security.ts";

export interface PreferenceState {
  values: Record<string, string>;
  sync: { instance: string; revision: number };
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
  writeStorage(cacheKey(active.id), JSON.stringify(active.state.values));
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

function localValues(): Record<string, string> {
  const fonts = loadFonts();
  const seeds = loadSeeds();
  const theme = loadTheme();
  const external = readStorage("commonroom-external-avatars") === "true";
  const notifications = readStorage("commonroom-notifications");
  return {
    theme,
    "palette.base": seeds.base,
    "palette.accent": seeds.accent,
    "font.chat": String(fonts.chat),
    "font.ui": String(fonts.ui),
    markdown: String(loadMarkdown()),
    latex: String(loadLatex()),
    name_colors: String(loadNameColors()),
    message_bars: String(loadMessageBars()),
    message_bar_opacity: String(loadMessageBarOpacity()),
    message_preview_height: String(messagePreviewMin),
    name_borders: String(loadNameBorders()),
    allow_html: String(loadMarkdownHtml()),
    external_avatars: String(external),
    ...(notifications === null
      ? {}
      : { notifications: String(notifications === "on") }),
  };
}

/** The server fills each missing key atomically; established values always win. */
export async function connectPreferences(
  id: string,
  transport: Transport,
  initial?: PreferenceState,
  background = false,
): Promise<PreferenceState> {
  disconnectPreferences();
  const attempt = generation;
  const local = localValues();
  const cached = readStorageJson(cacheKey(id));
  if (typeof cached === "object" && cached !== null) {
    for (const [key, value] of Object.entries(cached)) {
      if (Object.hasOwn(local, key) && typeof value === "string")
        local[key] = value;
    }
  }
  const needsSeed =
    !initial ||
    Object.keys(local).some((key) => !Object.hasOwn(initial.values, key));
  const seedInBackground = background && initial !== undefined && needsSeed;
  const state =
    initial && (!needsSeed || seedInBackground)
      ? initial
      : await transport(local, true);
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
    void transport(local, true)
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
