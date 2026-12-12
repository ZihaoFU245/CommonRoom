import type { PendingCommand } from "../features/conversation/requestLifecycle.ts";
import { serverBaseUrl } from "../api/server.ts";
import { api } from "../api/client.ts";
import { NetworkError } from "../api/networkError.ts";
import { errorMessage } from "../api/protocol.ts";
import {
  preferenceValue,
  receivePreferences,
} from "../features/preferences/account.ts";
import { notificationManual } from "../features/preferences/notificationMode.ts";
import { useMessageActions } from "./useMessageActions.ts";
import { useCommandNavigation } from "./useCommandNavigation.ts";
import { useCommandRequests } from "./useCommandRequests.ts";
import { useDeleteConfirmation } from "./useDeleteConfirmation.ts";
import { useOutgoingMessages } from "./useOutgoingMessages.ts";
import { useCommandPreferences } from "./useCommandPreferences.ts";
import { mediaMarkdown } from "../api/media.ts";
import { hasMessageContent } from "../features/conversation/messageContent.ts";
import { useMediaUploads } from "./useMediaUploads.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import type { RefObject } from "preact";
import { useMemo, useRef, useState } from "preact/hooks";
import {
  selectionReplyMarkdown,
  selectionReplyTail,
  type SelectionReply,
  type SelectionQuote,
} from "../features/conversation/selectionReply.ts";
import type {
  Snapshot,
  Room,
  Acknowledgement,
  BotCommands,
} from "../api/protocol.ts";
import { commandText } from "../features/conversation/console.ts";
import type { ValueRef } from "./refs.ts";
import {
  expandAlias,
  browserCommands,
  aliasHelp,
  aliasManual,
} from "../features/conversation/aliases.ts";
import {
  captureSubmission,
  deletionKind,
  submissionFrame,
} from "../features/conversation/submission.ts";
import type { ComposerSubmission } from "../features/conversation/submission.ts";

import { useCommandComposer } from "./useCommandComposer.ts";
import {
  saveReloadDraft,
  takeReloadDraft,
} from "../features/conversation/reloadDraft.ts";

interface Context {
  setNotificationsMuted: (muted: boolean) => Promise<void>;
  openNotificationSettings: () => void;
  botCommands: BotCommands[];
  selected: string;
  direct: boolean;
  peer: string | null;
  state: Snapshot;
  room: Room | undefined;
  socket: RefObject<WebSocket | null>;
  currentState: ValueRef<Snapshot>;
  input: RefObject<HTMLTextAreaElement>;
  alwaysSendWithEnter: boolean;
  desiredRoom: RefObject<string | null>;
  setSelected: (view: string) => void;
  append: (
    command: string,
    result?: string | null,
    error?: boolean,
    view?: string,
  ) => string;
  complete: (key: string, result: string, error?: boolean) => void;
  clearOutput: (view: string) => void;
  logout: () => void;
}
export function useCommands({
  setNotificationsMuted,
  openNotificationSettings,
  botCommands,
  selected,
  direct,
  peer,
  state,
  room,
  socket,
  currentState,
  input,
  alwaysSendWithEnter,
  desiredRoom,
  setSelected,
  append,
  complete,
  clearOutput,
  logout,
}: Context) {
  const preferences = useCommandPreferences(append);
  const {
    markdown,
    changeMarkdown,
    aliases,
    saveAliasMapping,
    removeAliasMapping,
  } = preferences;
  const permissions =
    room?.permissions ??
    state.private_access[selected]?.permissions ??
    (direct ? state.private_permissions : state.permissions);
  const serverCommands =
    room?.commands ??
    state.private_access[selected]?.commands ??
    (direct ? state.private_commands : state.commands);
  const availableCommands = useMemo(
    () => browserCommands(serverCommands, aliases),
    [serverCommands, aliases],
  );
  const canExecute = (name: string) =>
    serverCommands.some((command) => command.name === name);
  const navigation = useCommandNavigation({
    permissions,
    state,
    currentState,
    desiredRoom,
    setSelected,
    logout,
  });
  const outbox = useOutgoingMessages();
  const reloadIdentity = JSON.stringify([
    serverBaseUrl(),
    state.account_access.id,
  ]);
  const [restored] = useState(() => takeReloadDraft(reloadIdentity));
  function scopeForView(view: string) {
    return (
      state.rooms.find((room) => room.name === view)?.id ??
      state.private_access[view]?.id ??
      view
    );
  }
  const replyScope = room?.id ?? state.private_access[selected]?.id ?? selected;
  const [selectionDrafts, setSelectionDrafts] = useState(
    () => restored?.replies ?? new Map<string, readonly SelectionReply[]>(),
  );
  const selectionReplies = selectionDrafts.get(replyScope);
  const quoteKey = useRef(
    Math.max(
      0,
      ...[...selectionDrafts.values()].flatMap((replies) =>
        replies.map(({ key }) => key),
      ),
    ),
  );
  const [selectionEditor, setSelectionEditor] = useState<
    | {
        scope: string;
        key: number;
        previous?: SelectionReply;
      }
    | undefined
  >(restored?.editor);
  const activeReply =
    selectionEditor?.scope === replyScope
      ? selectionReplies?.find(({ key }) => key === selectionEditor.key)
      : undefined;

  function changeAnswer(key: number, answer: string, ready: boolean) {
    updateSelectionReplies((current) =>
      current.map((reply) =>
        reply.key === key ? { ...reply, answer, ready } : reply,
      ),
    );
  }
  function removeSelectionReply(key: number) {
    updateSelectionReplies((current) =>
      current.filter((reply) => reply.key !== key),
    );
    if (activeReply?.key === key) setSelectionEditor(undefined);
  }
  function cancelSelectionEdit() {
    if (!activeReply) return;
    const previous = selectionEditor?.previous;
    if (previous) changeAnswer(previous.key, previous.answer, previous.ready);
    else removeSelectionReply(activeReply.key);
    setSelectionEditor(undefined);
  }

  function updateSelectionReplies(
    update: (replies: readonly SelectionReply[]) => readonly SelectionReply[],
  ) {
    setSelectionDrafts((drafts) => {
      const current = drafts.get(replyScope);
      const next = update(current ?? []);
      if (next === current) return drafts;
      const updated = new Map(drafts);
      if (next.length) updated.set(replyScope, next);
      else updated.delete(replyScope);
      return updated;
    });
  }
  const { lifecycle, pending } = useCommandRequests(socket);
  const {
    draft,
    draftRef,
    captureDraftClear,
    readDraftForView,
    setDraft,
    replyTarget,
    setReplyTarget,
    hints,
    activeHint,
    edit,
    acceptHint,
    keydown,
    selectCaret,
    dismissHints,
  } = useCommandComposer({
    botCommands,
    identity: reloadIdentity,
    draftScope: replyScope,
    selected,
    direct,
    peer,
    state,
    room,
    input,
    pending,
    alwaysSendWithEnter,
    aliases,
    serverCommands,
    availableCommands,
    send,
    initialDraft: restored?.selected === selected ? restored.draft : undefined,
    initialReply: restored?.selected === selected ? restored?.reply : undefined,
  });
  const plainText = expandAlias(draft.trim(), aliases);
  const commandDraft = plainText.startsWith("/");
  const mediaUpload = useMediaUploads(
    room?.id ??
      (direct && peer ? `@direct:${peer}` : state.private_access[selected]?.id),
    state.sync?.instance,
  );
  const { deleteConfirmation, requestDelete, cancelDelete, confirmDelete } =
    useDeleteConfirmation();
  const { retract, editMessage, reactTo } = useMessageActions({
    permissions,
    username: state.username,
    lifecycle,
    socket,
    selected,
    replyTarget,
    setReplyTarget,
    requestDelete,
    handleAcknowledgement,
  });
  function send(event: Event) {
    event.preventDefault();
    if (activeReply) {
      if (
        !permissions.includes("w:message.create") ||
        !hasMessageContent(activeReply.answer)
      )
        return;
      changeAnswer(activeReply.key, activeReply.answer.trim(), true);
      setSelectionEditor(undefined);
      focusControl(input.current, { preventScroll: true });
      return;
    }
    if (mediaUpload.busy) return;
    const attachment = mediaUpload.attachment;
    if (attachment && !permissions.includes("w:media.upload")) return;
    if (attachment && commandDraft) {
      append(
        plainText,
        "Remove the attachment before running a command.",
        true,
      );
      return;
    }
    const attachmentMarkdown = attachment
      ? mediaMarkdown(attachment.media, serverBaseUrl())
      : null;
    if (attachment && !attachmentMarkdown) {
      append(
        plainText,
        "Invalid attachment address. Remove the attachment and upload it again.",
        true,
      );
      return;
    }
    const repliesToSend = commandDraft ? undefined : selectionReplies;
    if (repliesToSend?.some(({ ready }) => !ready)) return;
    const text = repliesToSend?.length
      ? [
          selectionReplyMarkdown(repliesToSend),
          attachmentMarkdown,
          selectionReplyTail(draft.trim(), markdown),
        ]
          .filter(Boolean)
          .join("\n\n")
      : attachment
        ? [attachmentMarkdown, plainText].filter(Boolean).join("\n\n")
        : plainText;
    if (
      !hasMessageContent(text) ||
      (text.startsWith("/") ? lifecycle.pending : !lifecycle.canSubmitMessage())
    )
      return;
    if (/[\uD800-\uDFFF]/u.test(text)) {
      append(text, "Remove invalid Unicode characters before sending.", true);
      return;
    }
    const local = preferences.handleLocalCommand(text);
    if (local) {
      if (local === "done") setDraft("");
      return;
    }
    if (/^\/man\s+\/?notifications$/u.test(text)) {
      append(text, notificationManual);
      setDraft("");
      return;
    }
    if (/^\/notifications(?:\s|$)/u.test(text)) {
      const argument = text.slice("/notifications".length).trim();
      if (argument === "install" || argument === "uninstall") {
        openNotificationSettings();
        append(
          text,
          argument === "install"
            ? "Choose Install in Notifications settings."
            : "Choose Uninstall in Notifications settings.",
        );
      } else if (argument === "mute" || argument === "unmute") {
        const entry = append(text, null);
        setNotificationsMuted(argument === "mute")
          .then(() =>
            complete(
              entry,
              argument === "mute"
                ? "Notifications muted."
                : "Notifications unmuted.",
            ),
          )
          .catch((cause: unknown) =>
            complete(entry, errorMessage(cause), true),
          );
      } else if (argument === "status") {
        append(text, "Notification status");
      } else if (!argument) {
        const id = room?.id ?? state.private_access[selected]?.id;
        const global = preferenceValue(
          "notification.global",
          state.preferences?.["notification.global"] ?? "default",
        );
        const key = `notification.${id}`;
        const rule = id
          ? preferenceValue(key, state.preferences?.[key] ?? global)
          : global;
        append(text, `Notification filter: ${rule}.`);
      } else {
        const filter =
          /^filter\s+(.+)\s+(global|here|#[^\s]+|@direct:[^\s]+)$/u.exec(
            argument,
          );
        const scope = filter?.[2];
        const raw = filter?.[1]?.trim();
        if (!scope || !raw) {
          append(
            text,
            "Usage: /notifications filter <rules> <scope>. See /man notifications.",
            true,
          );
          return;
        }
        const view = scope === "here" ? selected : scope.replace(/^#/u, "");
        const id =
          scope === "global"
            ? "global"
            : (state.rooms.find((candidate) => candidate.name === view)?.id ??
              state.private_access[view]?.id);
        if (!id) {
          append(text, "Choose a readable room or private chat.", true);
          return;
        }
        const rule =
          raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
        const entry = append(text, null);
        api
          .preferences(
            { [`notification.${id}`]: rule === "default" ? null : rule },
            false,
          )
          .then((result) => {
            receivePreferences(result);
            complete(entry, "Notification filter saved.");
          })
          .catch((cause: unknown) =>
            complete(entry, errorMessage(cause), true),
          );
      }
      setDraft("");
      return;
    }
    if (!text.startsWith("/") && Array.from(text).length > 4000) {
      append(text, "Messages support at most 4000 characters.", true);
      return;
    }
    if (
      !text.startsWith("/") &&
      (!selected || !permissions.includes("w:message.create"))
    ) {
      append(text, "This conversation is read-only.", true);
      return;
    }
    if (text.startsWith("/") && !canExecute(text.split(/\s+/)[0] ?? "")) {
      const command = text.split(/\s+/u)[0] ?? "";
      const scope = selected || "@global";
      append(
        text,
        `Command grant missing: ${command} in ${scope}. Action permissions alone do not enable a command. Check /permissions or /man ${command.slice(1)}.`,
        true,
      );
      return;
    }
    if (text === "/clear") {
      clearOutput(selected);
      setDraft("");
      return;
    }
    if (/^\/man\s+\/?alias$/u.test(text)) {
      append(text, aliasManual);
      setDraft("");
      return;
    }
    if (text === "/logout") {
      logout();
      return;
    }
    if (socket.current?.readyState !== WebSocket.OPEN) {
      append(text, new NetworkError().message, true);
      return;
    }
    if (direct && !peer && !text.startsWith("/")) {
      append(text, "Select a recipient to send a private message.", true);
      return;
    }
    const submission = captureSubmission({
      text,
      draft,
      selected,
      peer,
      replyId: replyTarget?.id ?? null,
      markdown: attachment || repliesToSend?.length ? true : markdown,
      ...(repliesToSend ? { selectionReplies: repliesToSend } : {}),
    });
    const kind = deletionKind(text);
    if (kind) return requestDelete(() => submitComposer(submission), kind);
    submitComposer(submission);
  }
  function submitComposer(submission: Readonly<ComposerSubmission>) {
    const { text, selected: view, replyId } = submission;
    const message = !text.startsWith("/");
    if (message ? !lifecycle.canSubmitMessage() : lifecycle.pending) return;
    const attached = message ? mediaUpload.attachment : null;
    const outgoingKey =
      message && !attached ? outbox.add(submission, replyTarget) : null;
    const clearSubmittedDraft = captureDraftClear(submission.draft);
    if (outgoingKey) {
      setDraft("");
      setReplyTarget(null);
      if (submission.selectionReplies) updateSelectionReplies(() => []);
    }
    dismissHints();
    lifecycle.submit({
      command: {
        text,
        room: view,
        key: text.startsWith("/") ? append(text, null, false, view) : null,
        reply: !!replyId && !text.startsWith("/"),
      },
      frame: submissionFrame(submission),
      parallel: message && !attached,
      complete: (data, current) => {
        if (attached && data.kind !== "error") {
          mediaUpload.published(attached.media.media_id);
          if (submission.selectionReplies)
            updateSelectionReplies((current) =>
              current === submission.selectionReplies ? [] : current,
            );
        }
        if (outgoingKey) {
          outbox.complete(outgoingKey, data);
        } else handleAcknowledgement(data, current, clearSubmittedDraft);
      },
    });
  }
  function handleAcknowledgement(
    data: Acknowledgement,
    current: PendingCommand,
    clearSubmittedDraft?: () => void,
  ) {
    const error = data.kind === "error";
    if (current.key) {
      const localHelp =
        !error && commandText(current.text) === "/help"
          ? `\n\n${aliasHelp(aliases)}`
          : "";
      complete(current.key, (data.text || "Done.") + localHelp, error);
    } else if (error) append(current.text, data.text, true, current.room);
    if (!error && !current.action) {
      clearSubmittedDraft?.();
      if (current.reply)
        setReplyTarget((reply) =>
          reply?.view === current.room ? null : reply,
        );
      if (commandText(current.text) === "/clear") clearOutput(current.room);
      navigation.acknowledge(current.text);
    }
  }
  return {
    mediaUpload: {
      ...mediaUpload,
      enabled: mediaUpload.enabled && permissions.includes("w:media.upload"),
    },
    markdown,
    changeMarkdown,
    aliases,
    saveAliasMapping,
    removeAliasMapping,
    permissions,
    debug: navigation.debug,
    draft,
    saveDraftForReload: () =>
      saveReloadDraft(
        reloadIdentity,
        draftRef.current,
        expandAlias(draftRef.current.trim(), aliases),
        selected,
        replyTarget,
        selectionDrafts,
        selectionEditor,
      ),
    commandDraft,
    pending:
      pending ||
      (commandDraft ? lifecycle.pending : !lifecycle.canSubmitMessage()),
    outgoing: outbox.outgoing,
    restoreOutgoing: (key: string) => {
      if (draftRef.current || selectionReplies?.length) return;
      const failed = outbox.outgoing.find(
        (item) => item.key === key && item.error,
      );
      if (!failed) return;
      const scope = scopeForView(failed.view);
      if (readDraftForView(scope) || selectionDrafts.get(scope)?.length) return;
      const item = outbox.take(key);
      if (!item) return;
      setSelected(item.view);
      setDraft(item.draft, scope);
      setReplyTarget(item.reply);
      if (item.selectionReplies.length)
        setSelectionDrafts((drafts) =>
          new Map(drafts).set(scope, item.selectionReplies),
        );
    },
    replyTarget,
    setReplyTarget,
    selectionReplies,
    activeReply,
    composerDraft: activeReply?.answer ?? draft,
    addSelectionReply(quote: SelectionQuote) {
      const key = ++quoteKey.current;
      updateSelectionReplies((current) => [
        ...current,
        { key, quote, answer: "", ready: false },
      ]);
      setSelectionEditor({ scope: replyScope, key });
      focusControl(input.current, { preventScroll: true });
    },
    editSelectionReply(this: void, reply: SelectionReply) {
      setSelectionEditor({
        scope: replyScope,
        key: reply.key,
        previous: reply,
      });
      focusControl(input.current, { preventScroll: true });
    },
    removeSelectionReply,
    cancelSelectionEdit,
    leaveSelectionEdit: () => setSelectionEditor(undefined),
    hints: activeReply ? [] : hints,
    activeHint,
    send,
    edit: (value: string) => {
      if (activeReply) changeAnswer(activeReply.key, value, false);
      else edit(value);
    },
    keydown: (event: Parameters<typeof keydown>[0]) => {
      if (!activeReply) return keydown(event);
      if (event.key === "Escape") {
        event.preventDefault();
        cancelSelectionEdit();
      }
      if (event.key === "Enter" && !event.shiftKey) send(event);
    },
    selectCaret,
    acceptHint,
    reactTo,
    editMessage,
    retract,
    deleteConfirmation,
    cancelDelete,
    confirmDelete,
    receive: lifecycle.receive,
    disconnect: lifecycle.disconnect,
    whenIdle: lifecycle.whenIdle,
  };
}
