import { serverBaseUrl } from "../../api/server.ts";

export function chatListStorageKey(id: string): string {
  return `commonroom-chat-list:${JSON.stringify([serverBaseUrl(), id])}`;
}
