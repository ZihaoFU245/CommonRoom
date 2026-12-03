import type { SelectionExcerpt } from "../features/conversation/selectionReply.ts";
import { focusControl } from "../features/preferences/inputFocus.ts";
import type { RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

const selectable = "[data-select-reply] .message-preview-content";
const controls = "button, input, textarea, select, [contenteditable]";

function surface(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest(
    selectable,
  );
}

export function SelectionReplyButton({
  history,
  onReply,
}: {
  history: RefObject<HTMLElement>;
  onReply: (id: string, excerpt: SelectionExcerpt) => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [selection, setSelection] = useState<{
    id: string;
    excerpt: SelectionExcerpt;
    rect: DOMRect;
    pointerY: number | null;
    touch: boolean;
  }>();
  useLayoutEffect(() => {
    let drag: number | null = null;
    let pointerY: number | null = null;
    let touch = false;
    const dismiss = () => setSelection(undefined);
    const update = () => {
      if (drag !== null) return;
      const selected = document.getSelection();
      if (!selected || selected.rangeCount !== 1 || selected.isCollapsed)
        return dismiss();
      const range = selected.getRangeAt(0);
      if (
        [range.startContainer, range.endContainer].some((node) =>
          (node instanceof Element ? node : node.parentElement)?.closest(
            controls,
          ),
        )
      )
        return dismiss();
      const content = surface(range.startContainer);
      const id = content?.closest<HTMLElement>("[data-select-reply]")?.dataset
        .selectReply;
      if (
        !id ||
        !content ||
        content !== surface(range.endContainer) ||
        !history.current?.contains(content) ||
        !content.isConnected
      )
        return dismiss();
      const text = selected.toString().trim();
      if (!text) return dismiss();
      const viewport = history.current.getBoundingClientRect();
      const preview =
        content.parentElement?.getBoundingClientRect() ?? viewport;
      const rects = Array.from(range.getClientRects()).filter(
        ({ width, height, bottom, top }) =>
          width &&
          height &&
          bottom > Math.max(viewport.top, preview.top) &&
          top < Math.min(viewport.bottom, preview.bottom),
      );
      if (!rects.length) return dismiss();
      const bounds = range.getBoundingClientRect();
      const prefix = range.cloneRange();
      prefix.selectNodeContents(content);
      prefix.setEnd(range.startContainer, range.startOffset);
      setSelection({
        id,
        excerpt: { text, offset: prefix.toString().length },
        rect: new DOMRect(
          bounds.left,
          Math.max(bounds.top, viewport.top),
          bounds.width,
          Math.min(bounds.bottom, viewport.bottom) -
            Math.max(bounds.top, viewport.top),
        ),
        pointerY,
        touch,
      });
    };
    const start = (event: PointerEvent) => {
      if (
        !(event.target instanceof Node) ||
        button.current?.contains(event.target)
      )
        return;
      pointerY = null;
      touch = event.pointerType === "touch";
      dismiss();
      if (
        event.button === 0 &&
        event.pointerType !== "touch" &&
        surface(event.target) &&
        history.current?.contains(event.target)
      )
        drag = event.pointerId;
    };
    const end = (event: PointerEvent) => {
      if (drag !== event.pointerId) return;
      drag = null;
      pointerY = event.clientY;
      update();
    };
    const cancel = (event: PointerEvent) => {
      if (drag === event.pointerId) drag = null;
    };
    const keydown = (event: KeyboardEvent) => {
      pointerY = null;
      if (
        !button.current ||
        button.current.style.visibility !== "visible" ||
        event.defaultPrevented
      )
        return;
      if (event.key === "Escape") {
        if (document.activeElement === button.current)
          focusControl(history.current, { preventScroll: true });
        dismiss();
      }
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        event.target instanceof Element &&
        (event.target === document.body ||
          (history.current?.contains(event.target) &&
            !event.target.closest(controls)))
      ) {
        event.preventDefault();
        focusControl(button.current, { preventScroll: true });
      }
    };
    document.addEventListener("selectionchange", update);
    document.addEventListener("pointerdown", start, true);
    document.addEventListener("pointerup", end, true);
    document.addEventListener("pointercancel", cancel, true);
    document.addEventListener("keydown", keydown);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    const viewport = window.visualViewport;
    viewport?.addEventListener("scroll", dismiss);
    viewport?.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("pointerdown", start, true);
      document.removeEventListener("pointerup", end, true);
      document.removeEventListener("pointercancel", cancel, true);
      document.removeEventListener("keydown", keydown);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      viewport?.removeEventListener("scroll", dismiss);
      viewport?.removeEventListener("resize", dismiss);
    };
  }, [history]);

  useLayoutEffect(() => {
    const element = button.current;
    if (!element || !selection) return;
    if (
      typeof element.showPopover === "function" &&
      !element.matches(":popover-open")
    ) {
      element.setAttribute("popover", "manual");
      element.showPopover();
    }
    const { rect, pointerY, touch } = selection;
    // A fixed fallback can be relative to the conversation's container.
    element.style.left = "0px";
    element.style.top = "0px";
    const {
      width,
      height,
      left: originX,
      top: originY,
    } = element.getBoundingClientRect();
    const viewport = window.visualViewport;
    const left = (viewport?.offsetLeft ?? 0) + 8;
    const top = (viewport?.offsetTop ?? 0) + 8;
    const right = left + (viewport?.width ?? window.innerWidth) - 16;
    const bottom = top + (viewport?.height ?? window.innerHeight) - 16;
    const x = (rect.left + rect.right - width) / 2;
    const above = Math.min(rect.top, pointerY ?? rect.top) - 10 - height;
    const below =
      Math.max(rect.bottom, pointerY ?? rect.bottom) + (touch ? 18 : 10);
    const fitsBelow = below + height <= bottom;
    // Leave room above touch selections for the system's Copy controls.
    const y =
      touch && fitsBelow
        ? below
        : above >= top
          ? above
          : fitsBelow
            ? below
            : null;
    element.style.visibility = y === null ? "hidden" : "visible";
    element.style.left = `${Math.max(left, Math.min(x, right - width)) - originX}px`;
    if (y !== null) element.style.top = `${y - originY}px`;
  }, [selection]);

  return selection ? (
    <button
      ref={button}
      class="selection-reply-button"
      type="button"
      aria-label="Reply to selected text"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        onReply(selection.id, selection.excerpt);
        document.getSelection()?.removeAllRanges();
        setSelection(undefined);
      }}
    >
      <span class="reply-icon" aria-hidden="true" />
    </button>
  ) : null;
}
