import { api } from "./client.ts";
import { isNetworkFailure } from "./networkError.ts";
import { loadNameColors } from "../features/preferences/formatting.ts";
import { connectPreferences } from "../features/preferences/account.ts";
import type { Snapshot } from "./protocol.ts";

export async function connectAccountPreferences(
  account: Snapshot,
  offline = false,
) {
  if (account.preferences === undefined || (offline && !account.sync)) return;
  await connectPreferences(
    account.account_access.id,
    api.preferences,
    account.sync
      ? { values: account.preferences, sync: account.sync }
      : undefined,
    true,
    !offline,
  );
}

/** Mount from the first authorized response. Seed unset settings concurrently. */
export async function loadInitialAccount() {
  const requestedColors = loadNameColors();
  const room =
    typeof location === "undefined"
      ? undefined
      : (new URLSearchParams(location.hash.slice(1)).get("room") ?? undefined);
  const account = await api.me(requestedColors, { room });
  await connectAccountPreferences(account);
  return account;
}

interface StartupDependencies {
  signal: AbortSignal;
  isOnline: () => boolean;
  readOfflineAccount: (server: string) => Promise<Snapshot | undefined>;
  readOfflineSessionEnd: (
    server: string,
  ) => Promise<"remote" | "expired" | undefined>;
  connectAccountPreferences: (
    account: Snapshot,
    offline?: boolean,
  ) => Promise<void>;
  loadInitialAccount: () => Promise<Snapshot>;
  loadDefaultServerUrl: (signal?: AbortSignal) => Promise<string>;
  serverBaseUrl: () => string;
  hasSavedServerUrl: () => boolean;
  hasRememberedServerUrl: () => boolean;
  rememberServerUrl: (url: string) => void;
}

type StartupOutcome =
  | { kind: "cached"; server: string; account: Snapshot }
  | { kind: "live"; server: string; account: Snapshot }
  | { kind: "signed_out"; server: string; reason: "remote" | "expired" };

/**
 * Resolve startup without waiting on the network when a cached session exists.
 * SERVER.txt is only fetched on a fresh browser with no manual override, no
 * previously used server, and no cached offline session.
 */
export async function openStartupSession(
  deps: StartupDependencies,
): Promise<StartupOutcome> {
  const initialServer = deps.serverBaseUrl();
  const cached = await deps.readOfflineAccount(initialServer);
  if (cached) {
    deps.rememberServerUrl(initialServer);
    await deps.connectAccountPreferences(cached, true);
    return { kind: "cached", server: initialServer, account: cached };
  }
  if (!deps.hasSavedServerUrl() && !deps.hasRememberedServerUrl()) {
    await deps.loadDefaultServerUrl(deps.signal);
  }
  const server = deps.serverBaseUrl();
  if (server !== initialServer) {
    const configuredCached = await deps.readOfflineAccount(server);
    if (configuredCached) {
      deps.rememberServerUrl(server);
      await deps.connectAccountPreferences(configuredCached, true);
      return { kind: "cached", server, account: configuredCached };
    }
  }
  if (!deps.isOnline()) {
    const ended = await deps.readOfflineSessionEnd(server);
    if (ended) return { kind: "signed_out", server, reason: ended };
  }
  try {
    const account = await deps.loadInitialAccount();
    deps.rememberServerUrl(server);
    return { kind: "live", server, account };
  } catch (error) {
    if (isNetworkFailure(error)) {
      const ended = await deps.readOfflineSessionEnd(server);
      if (ended) return { kind: "signed_out", server, reason: ended };
      const fallback = await deps.readOfflineAccount(server);
      if (fallback) {
        deps.rememberServerUrl(server);
        await deps.connectAccountPreferences(fallback, true);
        return { kind: "cached", server, account: fallback };
      }
    }
    throw error;
  }
}
