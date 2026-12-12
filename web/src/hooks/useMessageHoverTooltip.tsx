import { createPortal } from "preact/compat";
import type { JSX } from "preact";
import type { Message } from "../api/protocol.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

const hoverDelay = 180;
const selector = "[data-message-tooltip]";

function tooltipAnchor(target: EventTarget | null) {
  return target instanceof Element
    ? target.closest<HTMLElement>(selector)
    : null;
}

export function useMessageHoverTooltip(reactions: Message["reactions"]) {
  const hovered = useRef<HTMLElement | null>(null);
  const timer = useRef<number>();
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement>();

  function hide() {
    window.clearTimeout(timer.current);
    hovered.current = null;
    setAnchor(undefined);
  }

  useLayoutEffect(() => () => window.clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !anchor) return;
    if (!anchor.isConnected) {
      hovered.current = null;
      setAnchor(undefined);
      return;
    }
    element.textContent = anchor.dataset.messageTooltip ?? "";
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? window.innerWidth);
    const bottom = top + (viewport?.height ?? window.innerHeight);
    element.style.maxWidth = `min(24rem, ${Math.max(0, right - left - 16)}px)`;
    const bounds = anchor.getBoundingClientRect();
    const { width, height } = element.getBoundingClientRect();
    const above = bounds.top - height - 6;
    element.style.left = `${Math.max(left + 8, Math.min(bounds.left + (bounds.width - width) / 2, right - width - 8))}px`;
    element.style.top = `${above >= top + 8 ? above : Math.max(top + 8, Math.min(bounds.bottom + 6, bottom - height - 8))}px`;
    const dismiss = () => {
      hovered.current = null;
      setAnchor(undefined);
    };
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !anchor.closest("[inert]")
      ) {
        event.preventDefault();
        dismiss();
      }
    };
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    viewport?.addEventListener("scroll", dismiss);
    viewport?.addEventListener("resize", dismiss);
    document.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      viewport?.removeEventListener("scroll", dismiss);
      viewport?.removeEventListener("resize", dismiss);
      document.removeEventListener("keydown", escape, true);
    };
  }, [anchor, reactions]);

  return {
    events: {
      onPointerOver(event: JSX.TargetedPointerEvent<HTMLElement>) {
        if (event.pointerType === "touch") return;
        const target = tooltipAnchor(event.target);
        if (
          !target ||
          target === hovered.current ||
          !event.currentTarget.contains(target)
        )
          return;
        hide();
        hovered.current = target;
        timer.current = window.setTimeout(() => {
          if (target.isConnected && !target.closest("[inert]"))
            setAnchor(target);
        }, hoverDelay);
      },
      onPointerOut(event: JSX.TargetedPointerEvent<HTMLElement>) {
        const target = hovered.current;
        if (target && tooltipAnchor(event.relatedTarget) !== target) hide();
      },
      onPointerDownCapture: hide,
    },
    tooltip: anchor
      ? createPortal(
          <div class="message-hover-tooltip" aria-hidden="true" ref={panel} />,
          document.body,
        )
      : null,
  };
}
