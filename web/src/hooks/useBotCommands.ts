import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { api } from "../api/client.ts";
import type { BotCommands } from "../api/protocol.ts";
import { BotCommandCache } from "../features/conversation/botCommandCache.ts";

const RETRY_CHECK_MS = 15 * 60_000;
const EMPTY: BotCommands[] = [];

/** Fetch one directory on demand; WebSocket signals drive live updates and idle tabs rest for an hour. */
export function useBotCommands(
  conversationId: string | undefined,
  versions: ReadonlyMap<string, number>,
  authority: string,
  conversations: ReadonlyMap<string, string>,
  online: boolean,
  available = true,
  generation = 0,
) {
  const [, render] = useState(0);
  const { cache } = useMemo(
    () => ({
      authority,
      cache: new BotCommandCache(api.botCommands, () =>
        render((value) => value + 1),
      ),
    }),
    // A changed account, server instance or policy must never reuse private metadata.
    [authority],
  );
  const latest = useRef({ conversations, versions, available, generation });
  latest.current = { conversations, versions, available, generation };
  const pending = useRef<number | undefined>(undefined);
  const refresh = useCallback(() => {
    if (!document.hidden)
      cache.refresh(
        latest.current.conversations,
        latest.current.versions,
        latest.current.available,
        latest.current.generation,
      );
  }, [cache]);
  useEffect(() => () => cache.stop(), [cache]);
  useEffect(() => {
    if (!online || !available) return;
    const retry = window.setInterval(refresh, RETRY_CHECK_MS);
    const visibility = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener?.("visibilitychange", visibility);
    return () => {
      window.clearTimeout(pending.current);
      pending.current = undefined;
      window.clearInterval(retry);
      document.removeEventListener?.("visibilitychange", visibility);
    };
  }, [cache, online, available, refresh]);
  useEffect(() => {
    if (!available || conversations.size === 0) {
      window.clearTimeout(pending.current);
      pending.current = undefined;
      cache.clear();
      return;
    }
    if (!online || pending.current !== undefined) return;
    // Coalesce a burst without moving its first scheduled deadline.
    pending.current = window.setTimeout(() => {
      pending.current = undefined;
      refresh();
    }, 100);
  }, [cache, refresh, versions, conversations, online, available, generation]);
  const members = conversationId
    ? conversations.get(conversationId)
    : undefined;
  return conversationId && members !== undefined
    ? (cache.get(conversationId, members) ?? EMPTY)
    : EMPTY;
}
