import {
  recordClientMetric,
  applyClientMetricsPolicy,
  collectWorkerOutcomes,
} from "./clientMetrics.ts";
import { metric } from "./clientMetricSchema.ts";
import { mediaConfigCache } from "./mediaConfigCache.ts";
import { serverBaseUrl } from "./server.ts";
import type { PreferenceState } from "../features/preferences/account.ts";
import { isCleanupPreview } from "./roomCleanup.ts";
import { isCompletedAvatar } from "../features/preferences/avatar.ts";
import { responseJson } from "./responseJson.ts";
import { requestAbort } from "./requestAbort.ts";
import { mediaFileUrl } from "./mediaFile.ts";
import { invalidateMedia } from "../features/conversation/mediaInvalidation.ts";
import { mediaStatusCache } from "../features/conversation/mediaStatusCache.ts";
import { isNetworkFailure, NetworkError } from "./networkError.ts";
import {
  beginOfflineAccount,
  clearOfflineAccount,
  offlineAccountRevision,
  offlineWriteSession,
  readOfflineMediaList,
  saveOfflineMediaList,
  updateOfflineAccountExpiry,
} from "./offlineAccount.ts";
import { boundSnapshot } from "../features/conversation/historyCache.ts";
import { resolveMediaRead } from "../features/conversation/mediaController.ts";
import {
  isLibraryPage,
  isLibrarySections,
  sharedLibrarySections,
} from "./library.ts";
import type { LibraryAction, LibraryView } from "./library.ts";
import { isUploadTicket, isCompletedMedia, isMediaConfig } from "./media.ts";
import {
  attachmentPages,
  isAttachmentPage,
  type AttachmentListKind,
} from "./attachmentShares.ts";
import {
  isSnapshot,
  isHistory,
  isOk,
  responseError,
  isBotCommandDirectory,
} from "./protocol.ts";
import type {
  BotCommandDirectory,
  ClientFrame,
  HistoryRange,
} from "./protocol.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean | undefined;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    const fields =
      details !== null && typeof details === "object" ? details : undefined;
    this.code =
      fields && "code" in fields && typeof fields.code === "string"
        ? fields.code
        : undefined;
    this.retryable =
      fields && "retryable" in fields && typeof fields.retryable === "boolean"
        ? fields.retryable
        : undefined;
  }
}
export function isUnauthorized(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 401;
}

export function sendFrame(socket: WebSocket, frame: ClientFrame) {
  if (socket.readyState !== 1) throw new NetworkError();
  socket.send(JSON.stringify(frame));
}

async function request<T>(
  path: string,
  validate: (value: unknown) => value is T,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs = 15000,
  nameColors = false,
  onResponse?: (response: Response) => void,
): Promise<T> {
  const cancellation = requestAbort(timeoutMs, signal);
  let phase: "request" | "response" | "status" = "request";
  try {
    const base = serverBaseUrl();
    cancellation.signal.throwIfAborted();
    if (globalThis.navigator?.onLine === false) throw new NetworkError();
    const response = await fetch(new URL(`api/${path}`, base), {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      // Let the browser revalidate cached reads and reuse preflight approvals.
      cache: "default",
      signal: cancellation.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(body !== undefined || nameColors
        ? {
            headers: {
              ...(body === undefined
                ? {}
                : { "Content-Type": "application/json" }),
              ...(nameColors ? { "X-Chat-Name-Colors": "1" } : {}),
            },
          }
        : {}),
    });
    if (
      response.ok &&
      (path === "login" || path === "me" || path.startsWith("me?")) &&
      !cancellation.signal.aborted &&
      serverBaseUrl() === base
    ) {
      applyClientMetricsPolicy(
        base,
        response.headers.get("X-Chat-Client-Metrics"),
        response.headers.get("X-Chat-Client-Metrics-Series"),
      );
    }
    phase = "response";
    const value = await responseJson(response);
    phase = "status";
    cancellation.signal.throwIfAborted();
    if (response.status === 401) {
      await clearOfflineAccount(base);
      attachmentPages.clear();
      mediaConfigCache.clear();
      invalidateMedia(undefined, true).catch((error: unknown) => {
        console.error("Session media invalidation failed", error);
      });
    }
    if (!response.ok) {
      if (response.status >= 500) recordClientMetric(metric.apiServerError);
      else if (response.status >= 400 && response.status !== 401)
        recordClientMetric(metric.apiRejected);
      throw new ApiError(
        response.status,
        value === null
          ? `Server request failed (${response.status}).`
          : responseError(value),
        value,
      );
    }
    if (!validate(value)) {
      recordClientMetric(metric.apiInvalidResponse);
      throw new Error(
        "Invalid server response. Please reload or check the server version.",
      );
    }
    onResponse?.(response);
    return value;
  } catch (error) {
    if (cancellation.signal.aborted) {
      const reason: unknown = cancellation.signal.reason;
      if (reason instanceof DOMException && reason.name === "TimeoutError")
        recordClientMetric(metric.apiTimeout);
    } else if (
      phase === "request" ||
      (phase === "response" && error instanceof TypeError)
    ) {
      recordClientMetric(metric.apiNetworkError);
      if (error instanceof TypeError) throw new NetworkError(error);
    } else if (phase === "response") {
      recordClientMetric(metric.apiInvalidResponse);
    }
    throw error;
  } finally {
    cancellation.dispose();
  }
}

function isPreferences(value: unknown): value is PreferenceState {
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

interface PushSettings {
  public_key: string | null;
  installed: boolean;
  subscription_id?: string | null;
}

export interface SignedInDevice {
  id: string;
  label: string;
  last_active_at: number | null;
  current: boolean;
}

function isSignedInDevice(value: unknown): value is SignedInDevice {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "label" in value &&
    typeof value.label === "string" &&
    "last_active_at" in value &&
    (value.last_active_at === null ||
      (typeof value.last_active_at === "number" &&
        Number.isSafeInteger(value.last_active_at))) &&
    "current" in value &&
    typeof value.current === "boolean"
  );
}

async function updateSession(
  account: string,
  keep?: boolean,
  signal?: AbortSignal,
) {
  const server = serverBaseUrl();
  const session = await request(
    "session",
    (
      value,
    ): value is { ok: true; offline_expires: number; session_id: string } =>
      isOk(value) &&
      "offline_expires" in value &&
      typeof value.offline_expires === "number" &&
      Number.isSafeInteger(value.offline_expires) &&
      "session_id" in value &&
      typeof value.session_id === "string",
    { account_id: account, keep_logged_in: keep },
    signal,
  );
  await updateOfflineAccountExpiry(
    server,
    account,
    session.session_id,
    session.offline_expires * 1000,
  );
}

function isPushSettings(value: unknown): value is PushSettings {
  return (
    typeof value === "object" &&
    value !== null &&
    "public_key" in value &&
    (value.public_key === null || typeof value.public_key === "string") &&
    "installed" in value &&
    typeof value.installed === "boolean" &&
    (!("subscription_id" in value) ||
      value.subscription_id === null ||
      typeof value.subscription_id === "string")
  );
}

async function mediaList<T>(
  key: string,
  signal: AbortSignal,
  validate: (value: unknown) => value is T,
  load: () => Promise<T>,
) {
  const server = serverBaseUrl();
  const session = offlineWriteSession(server);
  try {
    const value = await load();
    signal.throwIfAborted();
    await saveOfflineMediaList(session, key, value);
    return value;
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status))
      await saveOfflineMediaList(session, key);
    if (!isNetworkFailure(error)) throw error;
    const saved = await readOfflineMediaList(server, key, validate);
    signal.throwIfAborted();
    if (saved !== undefined) return saved;
    throw error;
  }
}

export const api = {
  pushSettings: (signal: AbortSignal) =>
    request("notifications/push", isPushSettings, undefined, signal),
  installPush: (
    account: string,
    subscription: PushSubscriptionJSON,
    signal?: AbortSignal,
  ) =>
    request(
      "notifications/push",
      isOk,
      {
        account_id: account,
        subscription: {
          ...subscription,
          scope: new URL(".", document.baseURI).href,
        },
      },
      signal,
    ),
  uninstallPush: (account: string) =>
    request("notifications/push", isOk, {
      account_id: account,
      subscription: null,
    }),
  fileLink: async (href: string, signal: AbortSignal, download = false) => {
    const base = serverBaseUrl();
    const file = mediaFileUrl(href, base);
    if (file?.base !== base) throw new Error("Invalid managed file URL.");
    signal.throwIfAborted();
    const result = await resolveMediaRead(file.url.href, false, download, true);
    signal.throwIfAborted();
    if (!result.url || result.info.expired || result.info.unavailable)
      throw new ApiError(410, "Media unavailable.");
    return { url: result.url };
  },
  preferences: (values: Record<string, string | null>, initialize: boolean) =>
    request("preferences", isPreferences, { values, initialize }),
  pinContact: (username: string) =>
    request("preferences", isPreferences, {
      values: {},
      pin_contact: username,
    }),
  movePin: (id: string, neighbor: string, direction: "up" | "down") =>
    request("preferences", isPreferences, {
      values: {},
      move_pin: { id, neighbor, direction },
    }),
  resetNotificationFilters: () =>
    request("preferences", isPreferences, {
      values: {},
      reset_notification_filters: true,
    }),
  setDisplayName: (value: string | null, room?: string) =>
    request("displayname", isOk, { value, room }),
  setAvatar: (url: string | null) => request("avatars", isOk, { url }),
  renameAccount: (name: string) =>
    request("account", isOk, { action: "rename", name }),
  changePassword: (oldPassword: string, newPassword: string) =>
    request("account", isOk, {
      action: "change_password",
      old_password: oldPassword,
      new_password: newPassword,
    }),
  previewRoomCleanup: (id: string, age: string) =>
    request(
      `rooms/${encodeURIComponent(id)}/cleanup`,
      isCleanupPreview,
      { action: "preview", age },
      undefined,
      120000,
    ),
  clearRoomHistory: (id: string, preview: string) =>
    request(
      `rooms/${encodeURIComponent(id)}/cleanup`,
      isOk,
      { action: "clear", preview },
      undefined,
      120000,
    ),
  updateRoom: (
    id: string,
    update:
      | { action: "add" | "kick"; username: string }
      | { action: "rename"; name: string }
      | { action: "remove_avatar"; avatar: string }
      | { action: "leave" | "delete" },
  ) => request(`rooms/${encodeURIComponent(id)}`, isOk, update),
  allocateAvatar: (
    size: number,
    signal: AbortSignal,
    uploadId: string,
    room?: string,
  ) =>
    request(
      room
        ? `rooms/${encodeURIComponent(room)}/avatar/uploads`
        : "avatars/uploads",
      isUploadTicket,
      { size, upload_id: uploadId },
      signal,
    ),
  completeAvatar: (id: string, signal: AbortSignal, room?: string) =>
    request(
      `${room ? `rooms/${encodeURIComponent(room)}/avatar` : "avatars"}/uploads/${encodeURIComponent(id)}/complete`,
      isCompletedAvatar,
      {},
      signal,
      120000,
    ),
  mediaInfo: async (id: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const value = await resolveMediaRead(
      new URL(`api/media/${encodeURIComponent(id)}/file`, serverBaseUrl()).href,
    );
    signal.throwIfAborted();
    if (value.info.expired || value.info.unavailable)
      throw new ApiError(410, "Media unavailable.");
    return value.info;
  },
  cachedMediaStatus: (id: string) =>
    mediaStatusCache.peek(`${serverBaseUrl()}${id}`),
  mediaStatus: (id: string, signal: AbortSignal, refresh = false) => {
    signal.throwIfAborted();
    return mediaStatusCache.load(
      `${serverBaseUrl()}${id}`,
      async () =>
        (
          await resolveMediaRead(
            new URL(`api/media/${encodeURIComponent(id)}/file`, serverBaseUrl())
              .href,
            refresh,
          )
        ).info,
      refresh,
    );
  },
  library: (
    view: LibraryView,
    after: string,
    signal: AbortSignal,
    account = "",
  ) =>
    mediaList(
      JSON.stringify(["library", account, view, after]),
      signal,
      isLibraryPage,
      () =>
        view !== "owned" && !after
          ? sharedLibrarySections(
              JSON.stringify([serverBaseUrl(), account]),
              signal,
              (batchSignal) =>
                request(
                  "library?sections=true",
                  isLibrarySections,
                  undefined,
                  batchSignal,
                ),
            ).then((sections) => sections[view])
          : request(
              `library?owned=${view === "owned"}&recent=${view === "recent"}&after=${encodeURIComponent(after)}`,
              isLibraryPage,
              undefined,
              signal,
            ),
    ),
  libraryMove: (
    id: string,
    anchor: { before_id: string } | { after_id: string },
  ) =>
    request(`library/${encodeURIComponent(id)}`, isOk, {
      action: "move",
      ...anchor,
    }),
  libraryChange: (
    id: string,
    action: LibraryAction,
    source?: string,
    confirmLast = false,
  ) =>
    request(`library/${encodeURIComponent(id)}`, isOk, {
      action,
      source_conversation: source ?? null,
      confirm_last: confirmLast,
    }).then(async (result) => {
      await invalidateMedia([id]);
      return result;
    }),
  mediaConfig: (signal: AbortSignal) =>
    mediaConfigCache.load(serverBaseUrl(), signal, (sharedSignal) =>
      request("media/config", isMediaConfig, undefined, sharedSignal),
    ),
  allocateMedia: (
    conversationId: string,
    filename: string,
    size: number,
    signal: AbortSignal,
    hints: Record<string, string> = {},
  ) =>
    request(
      "media/uploads",
      isUploadTicket,
      { conversation_id: conversationId, filename, size, hints },
      signal,
    ),
  abandonMedia: (id: string) =>
    request(`media/uploads/${encodeURIComponent(id)}/abandon`, isOk, {}),
  completeMedia: (id: string, signal: AbortSignal) =>
    request(
      `media/uploads/${encodeURIComponent(id)}/complete`,
      isCompletedMedia,
      {},
      signal,
      120000,
    ),
  botCommands: async (signal: AbortSignal): Promise<BotCommandDirectory> => {
    const conversations: BotCommandDirectory["conversations"] = [];
    let after: string | undefined;
    do {
      const page = await request(
        `bot-commands${after === undefined ? "" : `?after=${encodeURIComponent(after)}`}`,
        isBotCommandDirectory,
        undefined,
        signal,
      );
      conversations.push(...page.conversations);
      if (!page.next) return { conversations };
      if (after !== undefined && page.next <= after)
        throw new Error("Command directory cursor did not advance.");
      after = page.next;
    } while (!signal.aborted);
    signal.throwIfAborted();
    return { conversations };
  },
  me: async (nameColors = false, startup?: { room?: string | undefined }) => {
    const base = serverBaseUrl();
    const cacheRevision = offlineAccountRevision();
    const query = new URLSearchParams();
    if (startup) {
      query.set("colors", nameColors ? "1" : "0");
      if (startup.room) query.set("room", startup.room);
    }
    let expires = 0;
    let sessionId: string | undefined;
    const result = await request(
      startup ? `me?${query}` : "me",
      isSnapshot,
      undefined,
      undefined,
      15000,
      !startup && nameColors,
      (response) => {
        expires = Number(response.headers.get("x-chat-session-expires")) * 1000;
        sessionId = response.headers.get("x-chat-session-id") ?? undefined;
      },
    );
    if (serverBaseUrl() === base) {
      mediaConfigCache.observeInstance(base, result.sync?.instance);
      if (expires) {
        const bounded = boundSnapshot(result);
        await beginOfflineAccount(
          base,
          bounded,
          expires,
          sessionId,
          cacheRevision,
          nameColors,
          bounded.direct.length === result.direct.length &&
            bounded.rooms.every((room, index) => room === result.rooms[index]),
        );
        if (sessionId)
          void collectWorkerOutcomes(base, sessionId).catch(() => {});
      }
    }
    return result;
  },
  session: () => request("session", isOk),
  sessionDuration: (signal: AbortSignal) =>
    request(
      "session",
      (
        value,
      ): value is { ok: true; account_id: string; keep_logged_in: boolean } =>
        isOk(value) &&
        "account_id" in value &&
        typeof value.account_id === "string" &&
        "keep_logged_in" in value &&
        typeof value.keep_logged_in === "boolean",
      undefined,
      signal,
    ),
  setSessionDuration: (account: string, keep: boolean) =>
    updateSession(account, keep),
  refreshSession: (account: string, signal: AbortSignal) =>
    updateSession(account, undefined, signal),
  signedInDevices: (signal: AbortSignal) =>
    request(
      "session/devices",
      (value): value is { account_id: string; devices: SignedInDevice[] } =>
        typeof value === "object" &&
        value !== null &&
        "account_id" in value &&
        typeof value.account_id === "string" &&
        "devices" in value &&
        Array.isArray(value.devices) &&
        value.devices.every(isSignedInDevice),
      undefined,
      signal,
    ),
  revokeDevice: (account: string, device: string) =>
    request("session/devices", isOk, {
      account_id: account,
      device_id: device,
    }),
  version: (signal: AbortSignal) =>
    request(
      "version",
      (value): value is { server_version: string } =>
        typeof value === "object" &&
        value !== null &&
        "server_version" in value &&
        typeof value.server_version === "string",
      undefined,
      signal,
      5000,
    ),
  login: async (username: string, password: string) => {
    attachmentPages.clear();
    mediaConfigCache.clear();
    await invalidateMedia(undefined, true);
    const result = await request("login", isOk, { username, password });
    await clearOfflineAccount(serverBaseUrl());
    mediaConfigCache.clear();
    await invalidateMedia(undefined, true);
    return result;
  },
  register: (username: string, password: string, invite: string) =>
    request("register", isOk, { username, password, invite }),
  logout: async () => {
    attachmentPages.clear();
    mediaConfigCache.clear();
    await invalidateMedia(undefined, true);
    const result = await request("logout", isOk, {});
    await clearOfflineAccount(serverBaseUrl());
    mediaConfigCache.clear();
    await invalidateMedia(undefined, true);
    return result;
  },
  attachmentShares: (
    view: string,
    cursor: string | null,
    signal: AbortSignal,
    kind: AttachmentListKind,
  ) => {
    const query = new URLSearchParams({ view, kind });
    if (cursor) query.set("cursor", cursor);
    const path = `media?${query}`;
    return mediaList(path, signal, isAttachmentPage, () =>
      request(path, isAttachmentPage, undefined, signal),
    );
  },
  history: (
    view: string,
    signal: AbortSignal,
    range: HistoryRange = {},
    nameColors = false,
  ) => {
    const query = new URLSearchParams({ view });
    for (const [key, value] of Object.entries(range))
      query.set(key, String(value));
    return request(
      `history?${query.toString()}`,
      isHistory,
      undefined,
      signal,
      15000,
      nameColors,
    );
  },
  read: (view: string, through: number) =>
    request("read", isOk, { view, through }),
  /** `room` is a stable room ID; null sets the `@global` color. */
  color: (color: string | null, room: string | null) =>
    request("color", isOk, { color, room }),
};
