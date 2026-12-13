import {
  backgroundSessionEnded,
  backgroundBuild,
  claimBackgroundReplay,
  finishBackgroundReplay,
  readBackgroundPreferences,
} from "./api/offlineAccount.ts";
import { fetchAppBuild } from "./api/appBuild.ts";
import { requestAbort } from "./api/requestAbort.ts";

const periodicTag = "commonroom-periodic";
const retryTag = "commonroom-reconnect";
const periodicInterval = 30 * 60_000;
const pushInterval = 15_000;
const buildInterval = 30 * 60_000;
let nextBuildCheck = 0;

export { periodicTag, retryTag };

interface SyncReport {
  messages: string;
  build: string;
  status?: number;
  frames?: number;
}

export async function syncOnWake(
  scope: string,
  source?: { session: string; view: string } | "reconnect",
  resumeMedia?: (server: string, session: string) => Promise<void>,
) {
  const started = performance.now();
  const push = typeof source === "object" ? source : undefined;
  const report: SyncReport = {
    messages: "skipped: disabled",
    build: "skipped: disabled",
  };
  try {
    const settings = await readBackgroundPreferences(scope);
    const [replay] = await Promise.allSettled([
      settings.messages && (!push || settings.push)
        ? syncMessages(scope, push, source === "reconnect", report, resumeMedia)
        : undefined,
      (async () => {
        if (push) report.build = "skipped: push wake";
        else if (settings.updates) report.build = await checkBuild(scope);
      })().catch(() => {
        report.build = "failed";
      }),
    ]);
    if (replay.status === "rejected") throw replay.reason as unknown;
    return replay.value;
  } finally {
    console.debug("[CommonRoom] Background sync", {
      trigger: push
        ? "push"
        : source === "reconnect"
          ? "reconnect"
          : "periodic",
      ...report,
      durationMs: Math.round(performance.now() - started),
    });
  }
}

async function syncMessages(
  scope: string,
  push: { session: string; view: string } | undefined,
  reconnect: boolean,
  report: SyncReport,
  resumeMedia?: (server: string, session: string) => Promise<void>,
) {
  const claim = await claimBackgroundReplay(
    scope,
    reconnect ? 0 : push ? pushInterval : periodicInterval,
    push?.session,
  );
  if (!claim || typeof claim === "string") {
    report.messages = `skipped: ${claim ?? "storage unavailable"}`;
    if (claim === "busy" && reconnect)
      throw new Error("Background replay is already in progress.");
    return;
  }
  const request = {
    resume: claim.replay.cursor,
    session_id: claim.sessionId,
    colors: claim.replay.colors ? 1 : 0,
    delta: claim.replay.exact ? 1 : 0,
    view: push?.view,
  };
  const deadline = requestAbort(4000);
  try {
    const response = await fetch(new URL("api/sync", claim.server), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: deadline.signal,
    });
    report.status = response.status;
    if (response.status === 401) {
      const error: unknown = await response.json().catch(() => undefined);
      const remote =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "session_revoked";
      const ended = await finishBackgroundReplay(scope, claim, {
        ended: remote ? "remote" : "expired",
      });
      report.messages =
        ended ?? "skipped: session changed or storage unavailable";
      return ended && backgroundSessionEnded;
    }
    if (response.status === 204) {
      report.messages =
        (await finishBackgroundReplay(scope, claim, "unchanged")) ??
        "skipped: session changed or storage unavailable";
      return;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429 || response.status >= 500)
        throw new Error(`Background replay returned ${response.status}.`);
      report.messages =
        (await finishBackgroundReplay(scope, claim, "foreground")) ??
        "skipped: session changed or storage unavailable";
      return;
    }
    const result = await readReplay(response);
    report.messages =
      (await finishBackgroundReplay(scope, claim, result ?? "foreground")) ??
      "skipped: session changed or storage unavailable";
    if (report.messages === "applied" && typeof result === "object")
      report.frames = result.frames.length;
    return undefined;
  } catch (error) {
    report.messages = deadline.signal.aborted
      ? "failed: timeout"
      : "failed: replay interrupted";
    await finishBackgroundReplay(
      scope,
      claim,
      deadline.signal.aborted ? "timeout" : "failed",
    );
    throw error;
  } finally {
    deadline.dispose();
    // Never let an optional cache fill turn a committed replay into a failure.
    if (resumeMedia && ["applied", "no changes"].includes(report.messages))
      await resumeMedia(claim.server, claim.sessionId).catch(() => {});
  }
}

async function checkBuild(scope: string) {
  if (Date.now() < nextBuildCheck) return "skipped: cooldown";
  nextBuildCheck = Date.now() + buildInterval;
  const previous = await backgroundBuild(scope);
  if (previous && Date.now() - previous.checked < buildInterval)
    return "skipped: cooldown";
  // Revalidate the tiny UI-host document. The foreground stages changed builds.
  const deadline = requestAbort(3000);
  try {
    const build = await fetchAppBuild(scope, deadline.signal);
    if (!build) return "version unavailable";
    return (await backgroundBuild(scope, build))
      ? "checked"
      : "failed: storage unavailable";
  } finally {
    deadline.dispose();
  }
}

async function readReplay(response: Response) {
  const limit = 66 * 1024;
  const reader = response.body?.getReader();
  if (!reader) return;
  const data = new Uint8Array(limit);
  let length = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (length + part.value.length > limit) return;
      data.set(part.value, length);
      length += part.value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const value: unknown = JSON.parse(
    new TextDecoder().decode(data.subarray(0, length)),
  );
  if (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "foreground"
  )
    return "foreground" as const;
  if (
    typeof value === "object" &&
    value !== null &&
    "status" in value &&
    value.status === "updated" &&
    "resume" in value &&
    typeof value.resume === "string" &&
    /^[a-f0-9-]{36}$/u.test(value.resume) &&
    "frames" in value &&
    Array.isArray(value.frames) &&
    value.frames.length <= 5
  )
    return { cursor: value.resume, frames: value.frames as unknown[] };
  return undefined;
}
