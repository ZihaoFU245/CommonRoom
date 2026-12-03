import { api } from "./client.ts";
import { loadNameColors } from "../features/preferences/formatting.ts";
import { connectPreferences } from "../features/preferences/account.ts";
import { legacyChatPins } from "../features/preferences/chatPins.ts";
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
    offline ? {} : legacyChatPins(account),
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
