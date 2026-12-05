import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { readStorageJson, writeStorage } from "../api/browserStorage.ts";
import { api } from "../api/client.ts";
import type { Snapshot } from "../api/protocol.ts";
import { chatListStorageKey } from "../features/preferences/chatPins.ts";
import {
  changePreference,
  currentPreferences,
  preferenceValue,
  saveAccountPreferences,
  savedPreferences,
  subscribePreferences,
} from "../features/preferences/account.ts";
import { useEvent } from "./useEvent.ts";

type Flag = "pinned" | "unread";
type Preferences = Record<Flag, string[]>;

function load(key: string): Preferences {
  const data = readStorageJson(key);
  const list = (field: Flag): string[] => {
    const value: unknown =
      data && typeof data === "object" && Reflect.get(data, field);
    return Array.isArray(value)
      ? value.filter((item) => typeof item === "string")
      : [];
  };
  return { pinned: list("pinned"), unread: list("unread") };
}

export function useChatListPreferences(state: Snapshot) {
  const key = chatListStorageKey(state.account_access.id);
  const [cloud, setCloud] = useState(() =>
    currentPreferences(state.preferences),
  );
  useEffect(() => {
    const update = () => setCloud(currentPreferences(state.preferences));
    update();
    return subscribePreferences(update);
  }, [state.preferences]);
  const [stored, setStored] = useState(() => ({ key, value: load(key) }));
  const volatile = useRef<typeof stored>();
  const value = stored.key === key ? stored.value : load(key);
  const ids = useMemo(
    () =>
      new Map([
        ...state.rooms.map(({ name, id }) => [name, id] as const),
        ...Object.entries(state.private_access).map(
          ([view, { id }]) => [view, id] as const,
        ),
      ]),
    [state.rooms, state.private_access],
  );
  const identity = useCallback(
    (view: string) => {
      const id = ids.get(view);
      return id ? `id:${id}` : view;
    },
    [ids],
  );
  function localPreferences() {
    return volatile.current?.key === key ? volatile.current.value : load(key);
  }
  function saveLocalPreferences(value: Preferences) {
    const next = { key, value };
    volatile.current = writeStorage(key, JSON.stringify(value))
      ? undefined
      : next;
    setStored(next);
  }
  const change = useEvent((flag: Flag, view: string, enable: boolean) => {
    if (flag === "pinned" && state.preferences !== undefined) {
      const id = ids.get(view);
      if (!id) return;
      const pinKey = `pinned.${id}`;
      const current = preferenceValue(
        pinKey,
        state.preferences[pinKey] ?? "false",
      );
      if (enable === (current !== "false")) return;
      const positions = Object.entries(currentPreferences(state.preferences))
        .filter(
          ([key, value]) => key.startsWith("pinned.") && value !== "false",
        )
        .map(([, value]) => Number(value))
        .filter(Number.isSafeInteger);
      changePreference(
        pinKey,
        enable ? String(Math.max(0, ...positions) + 1) : "false",
      );
      return;
    }
    const current = localPreferences();
    const id = identity(view);
    const items = current[flag];
    if (enable === (items.includes(id) || items.includes(view))) return;
    saveLocalPreferences({
      ...current,
      [flag]: enable
        ? [...items, id]
        : items.filter((item) => item !== id && item !== view),
    });
  });
  const movePin = useEvent(
    async (view: string, neighbor: string, direction: "up" | "down") => {
      if (state.preferences !== undefined) {
        const id = ids.get(view);
        const neighborId = ids.get(neighbor);
        if (!id || !neighborId) return;
        await saveAccountPreferences(() =>
          api.movePin(id, neighborId, direction),
        );
        return;
      }
      const current = localPreferences();
      const pinned = [...current.pinned];
      const index = (name: string) => {
        const stable = pinned.lastIndexOf(identity(name));
        return stable >= 0 ? stable : pinned.lastIndexOf(name);
      };
      const from = index(view);
      const to = index(neighbor);
      const chat = pinned[from];
      const adjacent = pinned[to];
      if (
        chat === undefined ||
        adjacent === undefined ||
        from === to ||
        from > to !== (direction === "up")
      )
        return;
      pinned[from] = adjacent;
      pinned[to] = chat;
      saveLocalPreferences({ ...current, pinned });
    },
  );
  const clearUnread = useEvent((view: string) => change("unread", view, false));
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== key && event.key !== null) return;
      volatile.current = undefined;
      setStored({ key, value: load(key) });
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);
  return useMemo(() => {
    const pins =
      state.preferences === undefined
        ? new Map(value.pinned.map((id, index) => [id, index]))
        : new Map(
            Object.entries(cloud).flatMap(([key, position]) => {
              const number = Number(position);
              return key.startsWith("pinned.") &&
                position !== "false" &&
                Number.isSafeInteger(number) &&
                number >= 0
                ? [[`id:${key.slice("pinned.".length)}`, number] as const]
                : [];
            }),
          );
    const unread = new Set(value.unread);
    const pinPosition = (view: string) =>
      pins.get(identity(view)) ?? pins.get(view);
    const saved = savedPreferences(state.preferences);
    return {
      pinPosition,
      pinIsSaved: (view: string) => {
        if (state.preferences === undefined) return true;
        const id = ids.get(view);
        const rank = id && saved[`pinned.${id}`];
        return Boolean(rank && rank !== "false");
      },
      comparePins: (left: string, right: string) => {
        const a = pinPosition(left);
        const b = pinPosition(right);
        if (a === undefined) return b === undefined ? 0 : 1;
        if (b === undefined) return -1;
        const leftId = identity(left);
        const rightId = identity(right);
        return a - b || (leftId < rightId ? -1 : leftId > rightId ? 1 : 0);
      },
      isMarkedUnread: (view: string) =>
        unread.has(identity(view)) || unread.has(view),
      change,
      movePin,
      clearUnread,
    };
  }, [
    value,
    cloud,
    state.preferences,
    ids,
    identity,
    change,
    movePin,
    clearUnread,
  ]);
}
