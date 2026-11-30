import type { TimelineEntry } from "../features/conversation/console.ts";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import { useEvent } from "./useEvent.ts";
import type { VirtualTimelineHandle } from "./useVirtualTimeline.ts";
type JumpTarget = { id?: string; sequence?: number | undefined };

function findTarget(entries: TimelineEntry[], target: JumpTarget) {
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
  virtualWindow: { start: number; end: number; layoutVersion: number },
) {
  // A reply can point outside the virtual window, so scroll the timeline to its
  // sequence and center the row once that window renders.
  const pendingReply = useRef<JumpTarget | null>(null);
  const highlight = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const reduced = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
    const stopHighlight = () => {
      highlight.current?.cancel();
      highlight.current = null;
    };
    reduced.addEventListener("change", stopHighlight);
    return () => {
      pendingReply.current = null;
      stopHighlight();
      reduced.removeEventListener("change", stopHighlight);
    };
  }, [motionScope]);
  const reveal = useEvent((id: string, scroll = true) => {
    const element = document.getElementById(id);
    if (!element || !historyElement.current?.contains(element)) return false;
    atBottom.current = false;
    if (scroll) element.scrollIntoView({ block: "center" });
    // Reuse the hover wash so a jump is easy to follow, then let it fade.
    highlight.current?.cancel();
    highlight.current = null;
    if (globalThis.matchMedia("(prefers-reduced-motion: reduce)").matches)
      return true;
    highlight.current = element.animate(
      [
        { backgroundColor: "var(--wash)" },
        { backgroundColor: "var(--wash)", offset: 0.6 },
        { backgroundColor: "transparent" },
      ],
      { duration: 1200, easing: "ease-out" },
    );
    return true;
  });
  const jumpToReply = useEvent((target: JumpTarget) => {
    // A second click supersedes a jump whose history request is still pending.
    pendingReply.current = null;
    const entry = findTarget(entries, target);
    if (entry?.kind === "message") {
      const id = `message-${entry.message.id}`;
      atBottom.current = false;
      virtualTimeline.current?.scrollToSequence(
        entry.message.sequence,
        0,
        true,
        true,
        () => {
          reveal(id, false);
        },
      );
      return;
    }
    virtualTimeline.current?.cancelScroll?.();
    // The original is outside the loaded history; page around it by sequence.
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
    if (reveal(`message-${entry.message.id}`)) {
      pendingReply.current = null;
      return;
    }
    atBottom.current = false;
    virtualTimeline.current?.scrollToSequence(entry.message.sequence);
  }, [
    entries,
    atBottom,
    reveal,
    virtualTimeline,
    virtualWindow.start,
    virtualWindow.end,
    virtualWindow.layoutVersion,
  ]);
  return jumpToReply;
}
