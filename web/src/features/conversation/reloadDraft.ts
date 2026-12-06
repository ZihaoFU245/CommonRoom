import { readStorageJson, writeStorage } from "../../api/browserStorage.ts";
import { isMessage } from "../../api/protocol.ts";
import { redactCommand } from "./console.ts";
import type { SelectionReply } from "./selectionReply.ts";
import type { ReplyTarget } from "./submission.ts";

interface SelectionEditor {
  scope: string;
  key: number;
  previous?: SelectionReply;
}

const key = "commonroom-update-draft";

function isSelectionReply(value: unknown): value is SelectionReply {
  if (
    typeof value !== "object" ||
    value === null ||
    !("key" in value) ||
    typeof value.key !== "number" ||
    !("answer" in value) ||
    typeof value.answer !== "string" ||
    !("ready" in value) ||
    typeof value.ready !== "boolean" ||
    !("quote" in value) ||
    typeof value.quote !== "object" ||
    value.quote === null
  )
    return false;
  const quote = value.quote;
  return (
    "id" in quote &&
    typeof quote.id === "string" &&
    "from" in quote &&
    typeof quote.from === "string" &&
    "text" in quote &&
    typeof quote.text === "string" &&
    (!("sequence" in quote) || typeof quote.sequence === "number") &&
    (!("offset" in quote) || typeof quote.offset === "number")
  );
}

function isEditor(value: unknown): value is SelectionEditor {
  return (
    typeof value === "object" &&
    value !== null &&
    "scope" in value &&
    typeof value.scope === "string" &&
    "key" in value &&
    typeof value.key === "number" &&
    (!("previous" in value) || isSelectionReply(value.previous))
  );
}

export function takeReloadDraft(identity: string) {
  try {
    const storage = globalThis.sessionStorage;
    const value = readStorageJson(key, storage);
    storage.removeItem(key);
    if (
      typeof value !== "object" ||
      value === null ||
      !("identity" in value) ||
      value.identity !== identity ||
      !("expires" in value) ||
      typeof value.expires !== "number" ||
      value.expires <= Date.now() ||
      !("draft" in value) ||
      typeof value.draft !== "string" ||
      redactCommand(value.draft.trimStart()) !== value.draft.trimStart() ||
      !("selected" in value) ||
      typeof value.selected !== "string"
    )
      return;
    const replies = new Map<string, readonly SelectionReply[]>();
    if ("replies" in value && Array.isArray(value.replies)) {
      for (const pair of value.replies as unknown[]) {
        if (
          Array.isArray(pair) &&
          typeof pair[0] === "string" &&
          Array.isArray(pair[1]) &&
          pair[1].every(isSelectionReply)
        )
          replies.set(pair[0], pair[1]);
      }
    }
    const reply =
      "reply" in value &&
      isMessage(value.reply) &&
      "view" in value.reply &&
      typeof value.reply.view === "string"
        ? (value.reply as ReplyTarget)
        : null;
    return {
      draft: value.draft,
      selected: value.selected,
      reply,
      replies,
      editor:
        "editor" in value && isEditor(value.editor) ? value.editor : undefined,
    };
  } catch {
    // Session storage is optional and a previous build can leave an older shape.
    return undefined;
  }
}

export function saveReloadDraft(
  identity: string,
  draft: string,
  expanded: string,
  selected: string,
  reply: ReplyTarget | null,
  replies: Map<string, readonly SelectionReply[]>,
  editor: SelectionEditor | undefined,
) {
  const command = draft.trimStart();
  const safeDraft =
    redactCommand(command) === command && redactCommand(expanded) === expanded
      ? draft
      : "";
  const hasDraft = Boolean(safeDraft || reply || replies.size);
  try {
    const storage = globalThis.sessionStorage;
    if (!hasDraft) {
      storage?.removeItem(key);
      return true;
    }
    if (!storage) return false;
    return writeStorage(
      key,
      JSON.stringify({
        expires: Date.now() + 5 * 60_000,
        identity,
        selected,
        draft: safeDraft,
        reply,
        replies: [...replies],
        editor,
      }),
      storage,
    );
  } catch {
    return !hasDraft;
  }
}
