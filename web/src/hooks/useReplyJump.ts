import type { Message } from "../api/protocol.ts";
import type { ReplyJumpTarget } from "../features/conversation/selectionReply.ts";
import { prepareReplyExcerpt } from "../features/conversation/replyExcerptHighlight.ts";
import type { TimelineEntry } from "../features/conversation/console.ts";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { useEvent } from "./useEvent.ts";
import type { VirtualTimelineHandle } from "./useVirtualTimeline.ts";

function findTarget(entries: TimelineEntry[], target: ReplyJumpTarget) {
  return entries.find(
    (entry) =>
      entry.kind === "message" &&
      (target.id === undefined
        ? entry.message.sequence === target.sequence
        : entry.message.id === target.id),
  );
}

export function useReplyJump(
  entries: TimelineEntry[],
  motionScope: string,
  historyElement: RefObject<HTMLElement>,
  virtualTimeline: RefObject<VirtualTimelineHandle>,
  atBottom: RefObject<boolean>,
  loadSequence: (sequence: number) => void,
  expand: (message: Message, expanded: boolean) => void,
) {
  // A reply can point outside the virtual window, so scroll the timeline to its
  // sequence and center the row once that window renders.
  const pendingReply = useRef<ReplyJumpTarget | null>(null);
  const highlight = useRef<Animation | null>(null);
  const cancelExcerpt = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
    const stopHighlight = () => {
      highlight.current?.cancel();
      highlight.current = null;
    };
    reduced.addEventListener("change", stopHighlight);
    return () => {
      pendingReply.current = null;
      cancelExcerpt.current?.();
      cancelExcerpt.current = null;
      stopHighlight();
      reduced.removeEventListener("change", stopHighlight);
    };
  }, [motionScope]);
  const startJump = useEvent((message: Message, target: ReplyJumpTarget) => {
    const id = `message-${message.id}`;
    const excerpt =
      target.excerpt &&
      prepareReplyExcerpt(id, target.excerpt, () => expand(message, true));
    cancelExcerpt.current = excerpt ? excerpt.dispose : null;
    atBottom.current = false;
    virtualTimeline.current?.scrollToSequence(
      message.sequence,
      0,
      true,
      true,
      () => {
        if (excerpt?.highlight()) return;
        const element = document.getElementById(id);
        if (
          !element ||
          !historyElement.current?.contains(element) ||
          globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches
        )
          return;
        highlight.current = element.animate(
          [
            { backgroundColor: "var(--wash)" },
            { backgroundColor: "var(--wash)", offset: 0.6 },
            { backgroundColor: "transparent" },
          ],
          { duration: 1200, easing: "ease-out" },
        );
      },
      excerpt
        ? { resolve: excerpt.destination, cancel: excerpt.dispose }
        : undefined,
    );
  });
  const jumpToReply = useEvent((target: ReplyJumpTarget) => {
    // A second click supersedes a jump whose history request is still pending.
    pendingReply.current = null;
    cancelExcerpt.current?.();
    cancelExcerpt.current = null;
    highlight.current?.cancel();
    highlight.current = null;
    const entry = findTarget(entries, target);
    if (entry?.kind === "message") {
      startJump(entry.message, target);
      return;
    }
    virtualTimeline.current?.cancelScroll?.();
    if (!target.sequence) return;
    atBottom.current = false;
    pendingReply.current = target;
    loadSequence(target.sequence);
  });
  useLayoutEffect(() => {
    const target = pendingReply.current;
    if (!target) return;
    const entry = findTarget(entries, target);
    if (entry?.kind !== "message") return;
    pendingReply.current = null;
    startJump(entry.message, target);
  }, [entries, startJump]);
  return jumpToReply;
}
