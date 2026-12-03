import { readStorage, writeStorage } from "../../api/browserStorage.ts";
import { api } from "../../api/client.ts";
import { serverBaseUrl } from "../../api/server.ts";

function preferenceKey(account: string) {
  const scope = new URL(".", document.baseURI).href;
  return `commonroom-device-sign-in:${JSON.stringify([scope, serverBaseUrl(), account])}`;
}

export function deviceSignInChoice(account: string) {
  const choice = readStorage(preferenceKey(account));
  if (choice === "keep") return true;
  if (choice === "skip") return false;
  return undefined;
}

export async function saveDeviceSignInChoice(account: string, keep: boolean) {
  await api.setSessionDuration(account, keep);
  rememberDeviceSignInChoice(account, keep);
}

export function rememberDeviceSignInChoice(account: string, keep: boolean) {
  writeStorage(preferenceKey(account), keep ? "keep" : "skip");
}
