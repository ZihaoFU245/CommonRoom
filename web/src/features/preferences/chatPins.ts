import { readStorageJson } from "../../api/browserStorage.ts";
import type { Snapshot } from "../../api/protocol.ts";
import { serverBaseUrl } from "../../api/server.ts";

export function chatListStorageKey(id: string): string {
  return `commonroom-chat-list:${JSON.stringify([serverBaseUrl(), id])}`;
}

/** Import only conversations still visible to this account, using stable IDs. */
export function legacyChatPins(state: Snapshot): Record<string, string> {
  const data = readStorageJson(chatListStorageKey(state.account_access.id));
  const pins: unknown =
    data && typeof data === "object" && Reflect.get(data, "pinned");
  if (!Array.isArray(pins)) return {};
  const identities = new Map<string, string>();
  for (const [view, id] of [
    ...state.rooms.map(({ name, id }) => [name, id] as const),
    ...Object.entries(state.private_access).map(
      ([view, { id }]) => [view, id] as const,
    ),
  ]) {
    identities.set(view, id);
    identities.set(`id:${id}`, id);
  }
  const values: Record<string, string> = {};
  for (const [index, pin] of pins.entries()) {
    const id = typeof pin === "string" ? identities.get(pin) : undefined;
    if (id && !Object.hasOwn(values, `pinned.${id}`))
      values[`pinned.${id}`] = String(index);
  }
  return values;
}
