import { useEffect, useState } from "preact/hooks";
import { notificationsMuted } from "../features/preferences/notificationMute.ts";

export function useNotificationMute(
  muted: string | undefined,
  legacy: string | undefined,
  until: string | undefined,
) {
  const [, refresh] = useState(0);
  const permanent = notificationsMuted(muted, legacy, undefined);
  const deadline =
    !permanent && Number(until) * 1000 > Date.now() ? Number(until) * 1000 : 0;
  useEffect(() => {
    if (!deadline) return;
    let timer: number;
    function check() {
      clearTimeout(timer);
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        timer = window.setTimeout(check, Math.min(remaining, 2147483647));
      } else {
        refresh((n) => n + 1);
        document.removeEventListener("visibilitychange", check);
      }
    }
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [deadline]);
  return { muted: permanent || deadline > 0, deadline };
}
