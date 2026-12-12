import type { Hint } from "../features/conversation/completion.ts";
import type { ReplyTarget } from "../features/conversation/submission.ts";
import type { JSX, RefObject } from "preact";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import type { Snapshot, Room, Command, BotCommands } from "../api/protocol.ts";
import type { Aliases } from "../features/conversation/aliases.ts";
import { expandAlias } from "../features/conversation/aliases.ts";
import { suggestions } from "../features/conversation/console.ts";
import { mentionSuggestions } from "../features/conversation/interactions.ts";
import { botCommandSuggestions } from "../features/conversation/botCommands.ts";
import { notificationCommand } from "../features/preferences/notificationMode.ts";
import {
  focusControl,
  prefersManualTextInput,
} from "../features/preferences/inputFocus.ts";
import {
  cursorSuggestions,
  nextHint,
} from "../features/conversation/completion.ts";
import { useEvent } from "./useEvent.ts";
import {
  readComposerDraft,
  saveComposerDraft,
} from "../features/conversation/composerCache.ts";

interface Context {
  botCommands: BotCommands[];
  /** Server and account identity; scopes the per-conversation draft cache. */
  identity?: string;
  draftScope?: string;
  selected: string;
  direct: boolean;
  peer: string | null;
  state: Snapshot;
  room: Room | undefined;
  input: RefObject<HTMLTextAreaElement>;
  pending: boolean;
  alwaysSendWithEnter: boolean;
  aliases: Aliases;
  serverCommands: Command[];
  availableCommands: Command[];
  send: (event: Event) => void;
  initialDraft?: string | undefined;
  initialReply?: ReplyTarget | null | undefined;
}
/** Composer editing, completion, keyboard controls and reply selection. */
export function useCommandComposer({
  botCommands,
  identity,
  selected,
  draftScope = selected,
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
  initialDraft,
  initialReply,
}: Context) {
  const scopeKey = (view: string) => JSON.stringify([identity, view]);
  const key = scopeKey(draftScope);
  const drafts = useRef(new Map<string, string>());
  const revisions = useRef(new Map<string, number>());
  const readDraft = (view: string) =>
    drafts.current.get(scopeKey(view)) ??
    (identity ? readComposerDraft(identity, view, aliases) : "");
  const readDraftForView = useEvent(readDraft);
  const [draftState, updateDraft] = useState(() => {
    if (initialDraft !== undefined) drafts.current.set(key, initialDraft);
    return { key, text: initialDraft ?? readDraft(draftScope) };
  });
  const draft =
    draftState.key === key ? draftState.text : readDraft(draftScope);
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(
    initialReply ?? null,
  );
  const replyView = useRef(selected);
  const [hintIndex, setHintIndex] = useState(0);
  const [hintDismissed, setHintDismissed] = useState(false);
  const [caret, setCaret] = useState(draft.length);
  const [cycle, setCycle] = useState<{ hints: Hint[]; suffix: string } | null>(
    null,
  );
  const expectedCaret = useRef<number | null>(null);
  const lastCompletedIndex = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (
      expectedCaret.current !== null &&
      document.activeElement === input.current
    )
      input.current?.setSelectionRange(
        expectedCaret.current,
        expectedCaret.current,
      );
  }, [draft, caret, input]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const setDraft = useEvent((value: string, view: string = draftScope) => {
    const target = scopeKey(view);
    revisions.current.set(target, (revisions.current.get(target) ?? 0) + 1);
    drafts.current.set(target, value);
    if (identity) saveComposerDraft(identity, view, value, aliases);
    if (target === key) {
      draftRef.current = value;
      updateDraft({ key, text: value });
    }
  });
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;
  function captureDraftClear(submittedDraft: string) {
    if (draftRef.current !== submittedDraft) return undefined;
    const revision = revisions.current.get(key);
    return () => {
      if (
        activeIdentity.current === identity &&
        revisions.current.get(key) === revision
      )
        setDraft("", draftScope);
    };
  }
  useLayoutEffect(() => {
    if (draftState.key === key) return;
    updateDraft({ key, text: draft });
    setCaret(draft.length);
    setCycle(null);
    setHintIndex(0);
    setHintDismissed(false);
    expectedCaret.current = null;
    lastCompletedIndex.current = null;
  }, [key, draftState.key, draft]);
  useEffect(() => {
    if (pending || !draft) {
      setCycle(null);
      setHintIndex(0);
      expectedCaret.current = null;
      lastCompletedIndex.current = null;
    }
  }, [pending, draft]);
  useEffect(() => {
    if (replyView.current !== selected)
      setReplyTarget((current) =>
        current?.view === selected ? current : null,
      );
    replyView.current = selected;
    setCycle(null);
    setHintIndex(0);
  }, [selected, input]);
  useEffect(() => {
    setCycle(null);
    setHintIndex(0);
  }, [botCommands, state.bot_credentials, state.invite_hints]);
  const completion = useMemo(
    () =>
      cursorSuggestions(draft, caret, (prefix) => {
        if (prefix.startsWith("/")) {
          const argumentsStarted =
            /\s/u.test(prefix) && !prefix.startsWith("/alias ");
          const expanded = argumentsStarted
            ? expandAlias(prefix, aliases)
            : prefix;
          const catalogue = !argumentsStarted
            ? availableCommands
            : /^\/(?:notifications|man)(?:\s|$)/u.test(expanded)
              ? [...serverCommands, notificationCommand]
              : serverCommands;
          return suggestions(
            expanded,
            catalogue,
            state.users,
            state.available_rooms || state.rooms.map((r) => r.name),
            {
              bots: state.bots ?? [],
              botCredentials: state.bot_credentials ?? [],
              inviteHints: state.invite_hints ?? {},
              messages: direct
                ? state.direct.filter(
                    (message) =>
                      (message.from === state.username &&
                        message.to === peer) ||
                      (message.from === peer && message.to === state.username),
                  )
                : room?.messages || [],
              aliases: Object.keys(aliases),
              privateTargets: Object.keys(state.private_access),
              notificationRooms: state.rooms.map((item) => item.name),
              privateScopes: Object.keys(state.private_access).map((view) =>
                view.startsWith("@direct:")
                  ? `@private:${[state.username, view.slice(8)].sort().join(":")}`
                  : view,
              ),
            },
          );
        }
        return [
          ...botCommandSuggestions(prefix, botCommands),
          ...mentionSuggestions(
            prefix,
            direct
              ? [state.username, ...(peer ? [peer] : [])]
              : [...(room?.members || [])],
            !direct && room?.can_mention_all === true,
          ),
        ];
      }),

    [
      draft,
      caret,
      aliases,
      serverCommands,
      availableCommands,
      state.users,
      state.bots,
      state.bot_credentials,
      state.invite_hints,
      state.available_rooms,
      state.rooms,
      state.direct,
      state.private_access,
      state.username,
      direct,
      peer,
      room,
      botCommands,
    ],
  );
  const currentCompletion = cycle || completion;
  const hints = hintDismissed ? [] : currentCompletion.hints;
  const activeHint = Math.min(hintIndex, Math.max(0, hints.length - 1));

  function edit(value: string) {
    setDraft(value);
    setCaret(input.current?.selectionStart ?? value.length);
    setCycle(null);
    expectedCaret.current = null;
    lastCompletedIndex.current = null;
    setHintIndex(0);
    setHintDismissed(false);
  }
  function acceptHint(hint: Hint) {
    if (!hint?.value) return;
    setCycle(null);
    applyHint(hint);
    setHintIndex(0);
  }
  function applyHint(hint: Hint) {
    if (!hint.value) return;
    const position = hint.value.length - currentCompletion.suffix.length;
    expectedCaret.current = position;
    focusControl(input.current);
    setDraft(hint.value);
    setCaret(position);
  }
  function selectCaret() {
    const position = input.current?.selectionStart ?? draft.length;
    if (expectedCaret.current === position || position === caret) return;
    expectedCaret.current = null;
    setCaret(position);
    setCycle(null);
    setHintIndex(0);
    setHintDismissed(false);
  }
  function keydown(event: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>) {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      setHintDismissed(true);
      setCycle(null);
      return;
    }
    if (hints.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      lastCompletedIndex.current = null;
      setHintIndex(nextHint(activeHint, hints.length, event.key === "ArrowUp"));
      return;
    }
    const hint = hints[activeHint];
    if (event.key === "Tab" && event.shiftKey) return;
    if (event.key === "Tab" && hint?.value) {
      event.preventDefault();
      const index =
        cycle && lastCompletedIndex.current === activeHint
          ? nextHint(activeHint, hints.length)
          : activeHint;
      const candidate = hints[index];
      if (candidate) {
        if (candidate.advance) {
          setCycle(null);
          setHintIndex(0);
          lastCompletedIndex.current = null;
        } else {
          if (hints.length > 1) setCycle(currentCompletion);
          setHintIndex(index);
          lastCompletedIndex.current = index;
        }
        applyHint(candidate);
      }
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      (alwaysSendWithEnter || !prefersManualTextInput())
    ) {
      event.preventDefault();
      send(event);
    }
  }
  useEffect(() => {
    if (!pending) focusControl(input.current);
  }, [pending, input]);
  return {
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
    dismissHints: () => setHintDismissed(true),
  };
}
