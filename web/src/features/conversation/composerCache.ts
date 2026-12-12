import { readStorageJson, writeStorage } from "../../api/browserStorage.ts";
import { expandAlias, type Aliases } from "./aliases.ts";
import { redactCommand } from "./console.ts";

const maxConversations = 40;
const maxChars = 20_000;
const maxAge = 30 * 24 * 60 * 60 * 1000;

type StorageLike = Pick<Storage, "getItem" | "setItem">;
type Entry = { text: string; at: number };

function storageKey(identity: string) {
  return `commonroom-composer-drafts:${identity}`;
}

function load(identity: string, storage?: StorageLike) {
  const saved = readStorageJson(storageKey(identity), storage);
  const cutoff = Date.now() - maxAge;
  const entries = new Map<string, Entry>();
  if (Array.isArray(saved))
    for (const pair of saved as unknown[]) {
      if (!Array.isArray(pair)) continue;
      const [view, entry] = pair as unknown[];
      if (
        typeof view === "string" &&
        entry &&
        typeof entry === "object" &&
        "text" in entry &&
        typeof entry.text === "string" &&
        "at" in entry &&
        typeof entry.at === "number" &&
        Number.isFinite(entry.at) &&
        entry.at >= cutoff
      )
        entries.set(view, { text: entry.text, at: entry.at });
    }
  return entries;
}

function safeDraft(text: string, aliases: Aliases) {
  const command = text.trim();
  const expanded = expandAlias(command, aliases);
  return command &&
    text.length <= maxChars &&
    redactCommand(command) === command &&
    redactCommand(expanded) === expanded
    ? text
    : "";
}

export function readComposerDraft(
  identity: string,
  view: string,
  aliases: Aliases,
  storage?: StorageLike,
) {
  return safeDraft(load(identity, storage).get(view)?.text ?? "", aliases);
}

export function saveComposerDraft(
  identity: string,
  view: string,
  text: string,
  aliases: Aliases,
  storage?: StorageLike,
) {
  if (!view) return;
  const entries = load(identity, storage);
  const safe = safeDraft(text, aliases);
  if (!entries.delete(view) && !safe) return;
  if (safe) entries.set(view, { text: safe, at: Date.now() });
  writeStorage(
    storageKey(identity),
    JSON.stringify([...entries].slice(-maxConversations)),
    storage,
  );
}
