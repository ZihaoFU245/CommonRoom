/** Server directory URLs preserve API path prefixes. */
import { mediaConfigCache } from "./mediaConfigCache.ts";
import { invalidateMedia } from "../features/conversation/mediaInvalidation.ts";
import { readStorage, removeStorage, writeStorage } from "./browserStorage.ts";
import { clearOfflineAccount } from "./offlineAccount.ts";
import { requestAbort } from "./requestAbort.ts";

const defaultServerTimeoutMs = 3000;
let selectedServer: string | undefined;
let selectedScope: string | undefined;
const configuredDefaults = new Map<string, string | undefined>();

function deploymentScope(): string {
  return new URL(".", document.baseURI).href;
}

export function serverBaseUrl(): string {
  const scope = deploymentScope();
  if (selectedServer === undefined || selectedScope !== scope) {
    selectedScope = scope;
    selectedServer = savedServerUrl();
  }
  return selectedServer;
}

export function normalizeServerUrl(value: string): string {
  const input = value.trim();
  let url: URL;
  try {
    url = new URL(input.includes("://") ? input : `https://${input}`);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new TypeError("Enter a valid server URL.");
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError(
      "Use an HTTP or HTTPS URL without credentials, a query, or a fragment.",
    );
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/`;
  return url.href;
}

function storageKey(scope = deploymentScope()): string {
  return `commonroom-server:${scope}`;
}

function rememberedStorageKey(scope = deploymentScope()): string {
  return `commonroom-last-server:${scope}`;
}

function readStoredServerUrl(key: string): string | undefined {
  const saved = readStorage(key);
  try {
    if (saved) return normalizeServerUrl(saved);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    /* Invalid saved URLs fall back to this deployment. */
  }
  return undefined;
}

function defaultServerUrl(scope = deploymentScope()): string {
  return configuredDefaults.get(scope) ?? scope;
}

export function hasSavedServerUrl(): boolean {
  return readStoredServerUrl(storageKey()) !== undefined;
}

export function hasRememberedServerUrl(): boolean {
  return readStoredServerUrl(rememberedStorageKey()) !== undefined;
}

export function rememberServerUrl(value: string): void {
  const scope = deploymentScope();
  try {
    const url = normalizeServerUrl(value);
    writeStorage(rememberedStorageKey(scope), url);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
}

export function savedServerUrl(): string {
  const scope = deploymentScope();
  return (
    readStoredServerUrl(storageKey(scope)) ??
    readStoredServerUrl(rememberedStorageKey(scope)) ??
    defaultServerUrl(scope)
  );
}

function parseDefaultServerText(text: string): string | undefined {
  const lines = text
    .replace(/^\uFEFF/u, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const [line] = lines;
  if (lines.length !== 1 || !line) return undefined;
  try {
    return normalizeServerUrl(line);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

function setConfiguredDefault(scope: string, url: string | undefined): void {
  configuredDefaults.set(scope, url);
  if (
    deploymentScope() === scope &&
    readStoredServerUrl(storageKey(scope)) === undefined &&
    readStoredServerUrl(rememberedStorageKey(scope)) === undefined
  ) {
    selectedScope = scope;
    selectedServer = url ?? scope;
  }
}

export async function loadDefaultServerUrl(
  signal?: AbortSignal,
): Promise<string> {
  const scope = deploymentScope();
  if (
    readStoredServerUrl(storageKey(scope)) !== undefined ||
    readStoredServerUrl(rememberedStorageKey(scope)) !== undefined
  )
    return savedServerUrl();
  if (globalThis.navigator?.onLine === false) return savedServerUrl();
  const request = requestAbort(defaultServerTimeoutMs, signal);
  try {
    const response = await fetch(new URL("SERVER.txt", scope), {
      cache: "no-cache",
      credentials: "omit",
      redirect: "error",
      signal: request.signal,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      setConfiguredDefault(scope, undefined);
      return savedServerUrl();
    }
    if (!response.ok) {
      await response.body?.cancel();
      return savedServerUrl();
    }
    const contentType = response.headers.get("content-type");
    if (contentType && !/^text\/plain(?:$|\s*;)/iu.test(contentType)) {
      await response.body?.cancel();
      return savedServerUrl();
    }
    const configured = parseDefaultServerText(await response.text());
    setConfiguredDefault(scope, configured);
    return savedServerUrl();
  } catch {
    // Offline or unreachable UI hosts fall back to same origin.
    return savedServerUrl();
  } finally {
    request.dispose();
  }
}

export function saveServerUrl(value: string): string {
  const scope = deploymentScope();
  const trimmed = value.trim();
  const previous = selectedServer ?? savedServerUrl();
  let url: string;
  if (!trimmed) {
    if (!removeStorage(storageKey(scope))) {
      throw new Error(
        "Browser storage is unavailable. The server URL could not be saved.",
      );
    }
    removeStorage(rememberedStorageKey(scope));
    url = defaultServerUrl(scope);
  } else {
    url = normalizeServerUrl(trimmed);
    if (!writeStorage(storageKey(scope), url)) {
      throw new Error(
        "Browser storage is unavailable. The server URL could not be saved.",
      );
    }
  }
  selectedScope = scope;
  selectedServer = url;
  if (previous !== url)
    clearOfflineAccount(previous).catch((error: unknown) =>
      console.error("Offline account reset failed", error),
    );
  mediaConfigCache.clear();
  invalidateMedia(undefined, true).catch((error: unknown) =>
    console.error("Media access reset failed", error),
  );
  return url;
}
