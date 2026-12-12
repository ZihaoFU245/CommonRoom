import { createPortal } from "preact/compat";
import { createContext } from "preact";
import type { JSX, RefObject, VNode } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  canSwipeInPage,
  focusControl,
  rowSwipeAxis,
} from "../features/preferences/inputFocus.ts";
import { useEvent } from "../hooks/useEvent.ts";
import { reactionPickerTop } from "../hooks/useReactionPlacement.ts";

const interactive =
  "a, button, summary, input, textarea, select, video, audio, iframe, label, [contenteditable], [role='link'], [role='button'], .reaction-picker";
const messageImage = ".message-image, a:has(.message-image)";
const replyQuote = "button.reply-quote";
const replyDistance = 92;
const replyTravel = 116;
const replyIndicatorStart = 52;

type MenuPosition = {
  x: number;
  y: number;
  keyboard: boolean;
  touchHold?: true;
  sticker?: HTMLElement | undefined;
  media?: Element | null;
  alignToTrigger?: boolean;
  messageAnchor?: HTMLElement;
};

export const StickerActionsContext = createContext<
  | ((element: HTMLElement, action: MessageAction | undefined) => () => void)
  | undefined
>(undefined);

function positionReplyBadge(row: HTMLElement, history: HTMLElement) {
  const message = row.getBoundingClientRect();
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const historyTop = history.getBoundingClientRect().top + history.clientTop;
  const top = Math.max(message.top, historyTop, viewportTop);
  const bottom = Math.min(
    message.bottom,
    historyTop + history.clientHeight,
    viewportTop + (viewport?.height ?? window.innerHeight),
  );
  if (bottom > top)
    row.style.setProperty(
      "--reply-swipe-y",
      `${(top + bottom) / 2 - message.top}px`,
    );
  else row.style.removeProperty("--reply-swipe-y");
}

export function useMessageActionMenu(
  enabled: boolean,
  onSwipeReply?: () => void,
) {
  const row = useRef<HTMLElement>(null);
  const touchPointer = useRef(false);
  const [stickers] = useState(
    () => new WeakMap<HTMLElement, MessageAction | undefined>(),
  );
  const suppressTouchClick = useRef<Element>();
  const badgeResize = useRef<ResizeObserver>();
  const press = useRef<{
    id: number;
    x: number;
    y: number;
    timer: number;
    target: Element;
    replyRow: HTMLElement | undefined;
    replyHistory: HTMLElement | null | undefined;
    held: boolean;
    swiping: boolean;
  }>();
  const [position, setPosition] = useState<MenuPosition>();
  const registerSticker = useEvent(
    (element: HTMLElement, action: MessageAction | undefined) => {
      stickers.set(element, action);
      return () => {
        stickers.delete(element);
        setPosition((current) =>
          current?.sticker === element ? undefined : current,
        );
      };
    },
  );

  const cancelPress = useEvent(() => {
    const active = press.current;
    if (!active) return;
    clearTimeout(active.timer);
    active.target.removeAttribute("data-touch-held");
    active.replyRow?.removeAttribute("data-reply-swiping");
    active.replyRow?.removeAttribute("data-reply-ready");
    active.replyRow?.style.removeProperty("--reply-swipe-x");
    active.replyRow?.style.removeProperty("--reply-swipe-y");
    active.replyRow?.style.removeProperty("--reply-swipe-progress");
    badgeResize.current?.disconnect();
    badgeResize.current = undefined;
    window.removeEventListener("scroll", onPressScroll, true);
    press.current = undefined;
  });

  const onPressScroll = useEvent(() => {
    const active = press.current;
    if (!active?.replyRow || active.held) {
      cancelPress();
      return;
    }
    // Layout changes can scroll the timeline while a touch is still active.
    // Dismiss the hold; pointer cancellation handles native touch scrolling.
    clearTimeout(active.timer);
    active.target.removeAttribute("data-touch-held");
    if (active.swiping && active.replyHistory)
      positionReplyBadge(active.replyRow, active.replyHistory);
  });

  useLayoutEffect(() => {
    if (!enabled) setPosition(undefined);
    return cancelPress;
  }, [enabled, cancelPress]);

  function stickerAt(target: Element) {
    const sticker = target.closest<HTMLElement>(".sticker-hold-surface");
    return sticker && stickers.has(sticker) ? sticker : undefined;
  }

  function lockReplySwipe(
    start: NonNullable<typeof press.current>,
    dx: number,
    dy: number,
  ) {
    if (start.swiping) return true;
    if (start.timer && Math.hypot(dx, dy) > 10) {
      clearTimeout(start.timer);
      start.timer = 0;
      start.target.removeAttribute("data-touch-held");
    }
    const axis = rowSwipeAxis(dx, dy);
    if (!axis) return false;
    if (axis !== "horizontal" || !start.replyRow || start.held) {
      cancelPress();
      return false;
    }
    start.swiping = true;
    return true;
  }

  return {
    row,
    registerSticker,
    position: enabled ? position : undefined,
    stickerAction: position?.sticker
      ? stickers.get(position.sticker)
      : undefined,
    close: () => setPosition(undefined),
    gesture: {
      onPointerDown(event: JSX.TargetedPointerEvent<HTMLElement>) {
        cancelPress();
        if (!event.isPrimary) return;
        touchPointer.current = event.pointerType === "touch";
        suppressTouchClick.current = undefined;
        if (
          !enabled ||
          position ||
          !touchPointer.current ||
          !(event.target instanceof Element)
        )
          return;
        const sticker = stickerAt(event.target);
        const image = event.target.closest(messageImage);
        const interactiveTarget = event.target.closest(interactive);
        const media = sticker ?? image;
        const control = media ? null : interactiveTarget;
        const { clientX: x, clientY: y, pointerId: id } = event;
        const target = media ?? control ?? event.currentTarget;
        const replyRow =
          onSwipeReply &&
          (!interactiveTarget ||
            interactiveTarget.matches(replyQuote) ||
            (interactiveTarget === image && image.matches("img"))) &&
          canSwipeInPage(x)
            ? event.currentTarget
            : undefined;
        if (sticker) target.setAttribute("data-touch-held", "");
        const timer = window.setTimeout(() => {
          if (press.current) press.current.held = true;
          if (!control) {
            suppressTouchClick.current = target;
            setPosition({
              x,
              y,
              keyboard: false,
              touchHold: true,
              sticker,
              media,
            });
          } else {
            target.setAttribute("data-touch-held", "");
          }
        }, 500);
        press.current = {
          id,
          x,
          y,
          timer,
          target,
          replyRow,
          replyHistory: replyRow?.closest<HTMLElement>(".message-list"),
          held: false,
          swiping: false,
        };
        window.addEventListener("scroll", onPressScroll, {
          capture: true,
          passive: true,
        });
      },
      onPointerMove(event: JSX.TargetedPointerEvent<HTMLElement>) {
        const start = press.current;
        if (start?.id !== event.pointerId) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        const row = start.replyRow;
        if (!lockReplySwipe(start, dx, dy) || !row) return;
        const history = start.replyHistory;
        if (history && !row.hasAttribute("data-reply-swiping")) {
          const place = () => positionReplyBadge(row, history);
          place();
          if (typeof ResizeObserver === "function") {
            const resize = new ResizeObserver(place);
            badgeResize.current = resize;
            resize.observe(row);
            resize.observe(history);
          }
        }
        const offset = Math.max(-replyTravel, Math.min(replyTravel, dx));
        row.dataset.replySwiping = offset < 0 ? "left" : "right";
        row.toggleAttribute("data-reply-ready", Math.abs(dx) >= replyDistance);
        row.style.setProperty("--reply-swipe-x", `${offset}px`);
        row.style.setProperty(
          "--reply-swipe-progress",
          String(
            Math.max(
              0,
              Math.min(
                1,
                (Math.abs(offset) - replyIndicatorStart) /
                  (replyDistance - replyIndicatorStart),
              ),
            ),
          ),
        );
      },
      onTouchMove(event: JSX.TargetedTouchEvent<HTMLElement>) {
        const start = press.current;
        if (!start?.replyRow) return;
        const touch = event.touches[0];
        if (event.touches.length !== 1 || !touch) {
          cancelPress();
          return;
        }
        // Keep WebKit from starting a vertical pan midway through a reply swipe.
        if (
          lockReplySwipe(
            start,
            touch.clientX - start.x,
            touch.clientY - start.y,
          ) &&
          event.cancelable
        )
          event.preventDefault();
      },
      onPointerUp(event: JSX.TargetedPointerEvent<HTMLElement>) {
        const start = press.current;
        if (start?.id !== event.pointerId) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        // A fast flick can cross the threshold between the last move and release.
        const reply =
          Math.abs(dx) >= replyDistance && lockReplySwipe(start, dx, dy);
        if (
          start.swiping &&
          start.target.matches(`.message-image, ${replyQuote}`)
        )
          suppressTouchClick.current = start.target;
        cancelPress();
        if (reply && onSwipeReply) {
          onSwipeReply();
          navigator.vibrate?.(12);
        }
      },
      onPointerCancel: cancelPress,
      onLostPointerCapture: cancelPress,
      onClickCapture(event: JSX.TargetedMouseEvent<HTMLElement>) {
        const target = suppressTouchClick.current;
        if (!event.detail || !target || !(event.target instanceof Element))
          return;
        if (
          !target.contains(event.target) &&
          event.target !== target.closest(interactive)
        )
          return;
        suppressTouchClick.current = undefined;
        // The touch gesture has already acted on this control.
        event.preventDefault();
        event.stopPropagation();
      },
      onKeyDown(event: JSX.TargetedKeyboardEvent<HTMLElement>) {
        if (
          !enabled ||
          event.defaultPrevented ||
          event.isComposing ||
          (event.key !== "ContextMenu" &&
            !(event.shiftKey && event.key === "F10")) ||
          !(event.target instanceof Element) ||
          !event.currentTarget.contains(event.target) ||
          event.target.closest("input, textarea, select, [contenteditable]")
        )
          return;
        event.preventDefault();
        cancelPress();
        const bounds = event.currentTarget.getBoundingClientRect();
        setPosition({
          x: bounds.left,
          y: bounds.bottom,
          keyboard: true,
          messageAnchor: event.currentTarget,
        });
      },
      onContextMenu(event: JSX.TargetedMouseEvent<HTMLElement>) {
        if (
          !enabled ||
          event.defaultPrevented ||
          !(event.target instanceof Element) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        const sticker = stickerAt(event.target);
        const media = sticker ?? event.target.closest(messageImage);
        if (!media && event.target.closest(interactive)) return;
        event.preventDefault();
        const pointer = "pointerType" in event ? event.pointerType : undefined;
        if (pointer ? pointer === "touch" : touchPointer.current) return;
        cancelPress();
        setPosition({
          x: event.clientX,
          y: event.clientY,
          keyboard: false,
          sticker,
        });
      },
    },
  };
}

export type MessageAction = {
  label: string;
  accessibleLabel: string;
  description?: string | undefined;
  icon?: VNode;
  disabled: boolean;
  destructive?: boolean;
  run: () => void;
};

export function MessageActionMenu({
  position,
  trigger,
  actions,
  reaction,
  copyText,
  onSelectText,
  onClose,
  id,
  label = "Message actions",
  className = "",
  dismissOnAnchorPointerDown = false,
}: {
  position: MenuPosition;
  trigger: RefObject<HTMLElement>;
  actions: MessageAction[];
  reaction?:
    { label: string; render: (onDone: () => void) => VNode } | undefined;
  copyText?: string;
  onSelectText?: (() => void) | undefined;
  onClose: () => void;
  id?: string;
  label?: string;
  className?: string;
  dismissOnAnchorPointerDown?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  const reactionPoint = useRef<{ x: number; y: number }>();
  const [mode, setMode] = useState<"actions" | "reaction" | "copy">("actions");
  const showingPanel = mode !== "actions";
  close.current = onClose;
  const nativeFocus = "focusGroup" in HTMLElement.prototype;

  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    if (
      typeof element.showPopover === "function" &&
      !element.matches(":popover-open")
    ) {
      // The release that completes a hold lands outside the newly opened menu.
      // Let the existing outside pointer-down handler dismiss it on the next tap.
      element.setAttribute("popover", position.touchHold ? "manual" : "auto");
      element.showPopover();
    }
    const viewport = window.visualViewport;
    const place = () => {
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? innerWidth;
      const height = viewport?.height ?? innerHeight;
      element.style.maxHeight =
        mode === "reaction" ? "" : `${Math.max(0, height - 16)}px`;
      element.style.maxWidth = `${Math.max(0, width - 16)}px`;
      const point = reactionPoint.current;
      const { x, y } = point ?? position;
      const anchorElement =
        position.messageAnchor ??
        (position.alignToTrigger ? trigger.current : null);
      const anchor = point ? undefined : anchorElement?.getBoundingClientRect();
      const media = point ? undefined : position.media?.getBoundingClientRect();
      const image = point
        ? undefined
        : position.sticker?.querySelector("img")?.getBoundingClientRect();
      const mediaBottom = media?.bottom ?? anchor?.bottom ?? y;
      const mediaTop = media?.top ?? anchor?.top ?? y;
      const below = Math.max(mediaBottom, image?.bottom ?? mediaBottom) + 8;
      const above = Math.min(mediaTop, image?.top ?? mediaTop) - 8;
      const reactionTop =
        mode === "reaction"
          ? reactionPickerTop(element, top + 8, top + height - 8, above, below)
          : undefined;
      const bounds = element.getBoundingClientRect();
      const nextTop =
        reactionTop ??
        (below + bounds.height <= top + height - 8
          ? below
          : above - bounds.height >= top + 8
            ? above - bounds.height
            : y - 8 - bounds.height);
      const menuLeft =
        anchor && position.alignToTrigger
          ? anchor.right - bounds.width
          : (anchor?.left ?? x);
      element.style.left = `${Math.max(left + 8, Math.min(menuLeft, left + width - bounds.width - 8))}px`;
      element.style.top = `${Math.max(top + 8, Math.min(nextTop, top + height - bounds.height - 8))}px`;
      element.style.visibility = "visible";
    };
    place();
    if (mode === "copy") {
      const field = element.querySelector("textarea");
      focusControl(field, { preventScroll: true });
      field?.select();
    } else if (position.keyboard || showingPanel) {
      focusControl(element.querySelector<HTMLButtonElement>("button:enabled"), {
        preventScroll: true,
      });
    }

    const dismiss = () => close.current();
    const outside = (event: PointerEvent | FocusEvent) => {
      const media = position.media;
      if (
        event.target instanceof Node &&
        !element.contains(event.target) &&
        (!trigger.current?.contains(event.target) ||
          (dismissOnAnchorPointerDown && event.type === "pointerdown")) &&
        !(
          event.type === "focusin" &&
          media &&
          (media.contains(event.target) ||
            event.target === media.closest(interactive))
        )
      )
        dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (
        !showingPanel &&
        event.key === "Tab" &&
        element.contains(document.activeElement)
      ) {
        focusControl(trigger.current, { preventScroll: true });
        dismiss();
        return;
      }
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      focusControl(trigger.current, { preventScroll: true });
      dismiss();
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && element.contains(event.target))
        return;
      if (
        (showingPanel || position.messageAnchor) &&
        element.contains(document.activeElement)
      )
        place();
      else {
        if (position.keyboard && element.contains(document.activeElement))
          focusControl(trigger.current, { preventScroll: true });
        dismiss();
      }
    };
    const toggled = () => {
      if (!element.matches(":popover-open")) dismiss();
    };
    element.addEventListener("toggle", toggled);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", place);
    window.addEventListener("popstate", dismiss);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    const reactionResize =
      mode === "reaction" ? new ResizeObserver(place) : undefined;
    reactionResize?.observe(element);

    return () => {
      reactionResize?.disconnect();
      element.removeEventListener("toggle", toggled);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("popstate", dismiss);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [position, trigger, mode, showingPanel, dismissOnAnchorPointerDown]);

  function complete() {
    if (position.keyboard)
      focusControl(trigger.current, { preventScroll: true });
    onClose();
  }

  async function copyMessage() {
    if (!copyText) return;
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(copyText);
        if (panel.current) complete();
        return;
      }
    } catch {
      // Permission denial and insecure HTTP both leave the manual copy path.
    }
    if (panel.current) setMode("copy");
  }

  function navigate(event: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    const { key } = event;
    if (
      key !== "Home" &&
      key !== "End" &&
      (nativeFocus || (key !== "ArrowUp" && key !== "ArrowDown"))
    )
      return;
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
        "button:enabled",
      ),
    ];
    const index = items.findIndex((item) => item === document.activeElement);
    const next =
      key === "Home"
        ? 0
        : key === "End"
          ? items.length - 1
          : (index + (key === "ArrowUp" ? -1 : 1) + items.length) %
            items.length;
    event.preventDefault();
    focusControl(items[next], { preventScroll: true });
  }

  return createPortal(
    <div
      class={`message-action-menu ${showingPanel ? "message-action-panel" : ""} ${className}`}
      ref={panel}
      data-reaction-picker={mode === "reaction" ? "" : undefined}
    >
      {/* Reusing the menu node would remove focusgroup and warn in Chromium. */}
      {mode === "reaction" && reaction ? (
        <div
          key="reaction-picker"
          class="message-reaction-menu"
          role="dialog"
          aria-label={reaction.label}
        >
          {reaction.render(complete)}
        </div>
      ) : mode === "copy" ? (
        <div
          key="copy-message"
          class="message-copy-menu"
          role="dialog"
          aria-label="Copy message"
        >
          <p role="status">Select and copy the message text.</p>
          <textarea
            aria-label="Message text"
            readOnly
            rows={4}
            value={copyText}
            dir="auto"
          />
          <button type="button" onClick={complete}>
            Done
          </button>
        </div>
      ) : (
        <div
          key="message-actions"
          id={id}
          {...(nativeFocus
            ? { focusgroup: "menu nomemory" }
            : { role: "menu" })}
          class="message-action-items"
          aria-label={label}
          onKeyDown={navigate}
        >
          {reaction && (
            <button
              type="button"
              role={nativeFocus ? undefined : "menuitem"}
              tabIndex={nativeFocus ? undefined : -1}
              aria-label={reaction.label}
              onClick={(event) => {
                const pointer =
                  "pointerType" in event ? event.pointerType : undefined;
                if (
                  event.detail > 0 &&
                  (pointer ? pointer !== "touch" : !position.touchHold)
                ) {
                  reactionPoint.current = {
                    x: event.clientX,
                    y: event.clientY,
                  };
                }
                setMode("reaction");
              }}
            >
              Add reaction
            </button>
          )}
          {copyText && (
            <button
              type="button"
              role={nativeFocus ? undefined : "menuitem"}
              tabIndex={nativeFocus ? undefined : -1}
              onClick={() => {
                copyMessage().catch((error: unknown) => {
                  console.error("Copy message failed", error);
                });
              }}
            >
              Copy message
            </button>
          )}
          {copyText && onSelectText && (
            <button
              type="button"
              role={nativeFocus ? undefined : "menuitem"}
              tabIndex={nativeFocus ? undefined : -1}
              onClick={() => {
                onClose();
                onSelectText();
              }}
            >
              Select text
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              role={nativeFocus ? undefined : "menuitem"}
              tabIndex={nativeFocus ? undefined : -1}
              disabled={action.disabled}
              data-destructive={
                action.destructive || action.label === "Delete" ? "" : undefined
              }
              aria-label={
                action.description
                  ? `${action.accessibleLabel}. ${action.description}`
                  : action.accessibleLabel
              }
              onClick={() => {
                complete();
                action.run();
              }}
            >
              {action.icon}
              {action.label}
              {action.description && <small>{action.description}</small>}
            </button>
          ))}
        </div>
      )}
    </div>,
    document.body,
  );
}
