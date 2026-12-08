import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api } from "../api/client.ts";
import { errorMessage } from "../api/protocol.ts";
import type { BotActivity } from "../api/protocol.ts";
import { DisplayName } from "./DisplayName.tsx";
import { useNameColor } from "./NameColorContext.ts";

/**
 * Transient bot progress. Provisional text never enters durable history, unread
 * state or Markdown, and stays out of the live region so streaming does not
 * interrupt screen readers; the durable message is announced when it arrives.
 */
export function BotProgress({
  activities,
  canInterrupt,
}: {
  activities: BotActivity[];
  canInterrupt: boolean;
}) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  const panel = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);
  const live = activities.filter(
    (item) => item.expires > Math.max(now, Date.now() / 1000),
  );
  useLayoutEffect(() => {
    const viewport = panel.current;
    const rows = content.current;
    if (!viewport || !rows) return;
    const measure = () =>
      setScrollable(viewport.scrollHeight > viewport.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(rows);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const expiry = Math.min(
      ...activities
        .filter((item) => item.expires > now)
        .map((item) => item.expires),
    );
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(
      () => setNow(Date.now() / 1000),
      Math.max(0, expiry * 1000 - Date.now()) + 1,
    );
    return () => clearTimeout(timer);
  }, [activities, now]);
  return (
    // The live region stays mounted empty so first activity is announced.
    <div
      ref={panel}
      class={`bot-progress${live.length ? " live" : ""}`}
      role="status"
      aria-label="Bot activity"
      aria-live="polite"
      aria-atomic="false"
      tabIndex={live.length && scrollable ? 0 : undefined}
    >
      <div ref={content}>
        {live.map((item) => (
          <BotActivityRow
            key={JSON.stringify([
              item.conversation_id,
              item.account_id,
              item.run_id,
            ])}
            activity={item}
            canInterrupt={canInterrupt}
          />
        ))}
      </div>
    </div>
  );
}

function BotActivityRow({
  activity,
  canInterrupt,
}: {
  activity: BotActivity;
  canInterrupt: boolean;
}) {
  const [stop, setStop] = useState<"ready" | "pending" | "sent">("ready");
  const [failure, setFailure] = useState("");
  async function interrupt() {
    if (!activity.run_id || stop !== "ready") return;
    setStop("pending");
    setFailure("");
    await api.interruptBot(
      activity.account_id,
      activity.conversation_id,
      activity.run_id,
    );
    setStop("sent");
  }
  const name = activity.username?.trim() || "Bot";
  const color = useNameColor(name);
  const draft = activity.draft?.trim();
  return (
    <div class="bot-activity">
      <div class="bot-activity-line">
        <strong class="bot-activity-name" data-name-color={color}>
          <DisplayName name={name} />
        </strong>
        <span class="bot-activity-state">
          {draft ? "is drafting" : "is working"}
        </span>
        <span class="bot-activity-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {canInterrupt && activity.run_id && (
          <button
            type="button"
            class="bot-activity-stop"
            aria-label={`${stop === "ready" ? "Stop" : stop === "pending" ? "Sending stop request to" : "Stop requested for"} ${name}`}
            aria-disabled={stop !== "ready"}
            onClick={() => {
              interrupt().catch((error: unknown) => {
                setFailure(errorMessage(error));
                setStop("ready");
              });
            }}
          >
            {stop === "ready"
              ? "Stop"
              : stop === "pending"
                ? "Sending…"
                : "Stop requested"}
          </button>
        )}
        {failure && <span class="bot-activity-stop-error">{failure}</span>}
      </div>
      {draft && (
        <p class="bot-activity-draft" dir="auto" aria-hidden="true">
          {draft}
        </p>
      )}
    </div>
  );
}
