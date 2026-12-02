import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useEvent } from "./useEvent.ts";

export function useChatRowMenu<T extends HTMLElement = HTMLButtonElement>(
  mobile: boolean,
  active: boolean,
  { touchHold = mobile } = {},
) {
  const trigger = useRef<T>(null);
  const [menu, setMenu] = useState<{
    view: string;
    position: { x: number; y: number; keyboard: boolean; touchHold?: true };
  }>();
  const press = useRef<{
    timer: number;
    id: number;
    x: number;
    y: number;
  }>();
  const heldRow = useRef<T>();

  const cancelPress = useEvent(() => {
    if (!press.current) return;
    clearTimeout(press.current.timer);
    press.current = undefined;
  });
  const close = useEvent(() => setMenu(undefined));
  useLayoutEffect(() => {
    close();
    if (touchHold && active)
      window.addEventListener("scroll", cancelPress, true);
    return () => {
      cancelPress();
      heldRow.current = undefined;
      window.removeEventListener("scroll", cancelPress, true);
    };
  }, [touchHold, active, cancelPress, close]);

  function open(
    view: string,
    button: T,
    position: NonNullable<typeof menu>["position"],
  ) {
    if (!active) return;
    trigger.current = button;
    setMenu({ view, position });
  }

  function openFromButton(view: string, button: T, keyboard: boolean) {
    if (menu?.view === view && trigger.current === button && !keyboard) {
      close();
      return;
    }
    const bounds = button.getBoundingClientRect();
    open(view, button, { x: bounds.left, y: bounds.bottom, keyboard });
  }

  return {
    menu,
    trigger,
    close,
    openFromButton,
    rowEvents(view: string) {
      return {
        onPointerDown(event: JSX.TargetedPointerEvent<T>) {
          cancelPress();
          heldRow.current = undefined;
          if (
            !touchHold ||
            !active ||
            !event.isPrimary ||
            event.pointerType !== "touch"
          )
            return;
          const {
            currentTarget: row,
            pointerId: id,
            clientX: x,
            clientY: y,
          } = event;
          const timer = window.setTimeout(() => {
            heldRow.current = row;
            open(view, row, { x, y, keyboard: false, touchHold: true });
          }, 500);
          press.current = { timer, id, x, y };
        },
        onPointerMove(event: JSX.TargetedPointerEvent<T>) {
          const start = press.current;
          if (
            start?.id === event.pointerId &&
            Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10
          )
            cancelPress();
        },
        onPointerUp: cancelPress,
        onPointerCancel: cancelPress,
        onLostPointerCapture: cancelPress,
        onClickCapture(event: JSX.TargetedMouseEvent<T>) {
          if (!event.detail || heldRow.current !== event.currentTarget) return;
          heldRow.current = undefined;
          event.preventDefault();
          event.stopPropagation();
        },
        onContextMenu(event: JSX.TargetedMouseEvent<T>) {
          event.preventDefault();
          if (
            !mobile &&
            !press.current &&
            !heldRow.current &&
            !("pointerType" in event && event.pointerType === "touch")
          )
            open(view, event.currentTarget, {
              x: event.clientX,
              y: event.clientY,
              keyboard: false,
            });
        },
        onKeyDown(event: JSX.TargetedKeyboardEvent<T>) {
          if (
            event.key !== "ContextMenu" &&
            !(event.shiftKey && event.key === "F10")
          )
            return;
          event.preventDefault();
          openFromButton(view, event.currentTarget, true);
        },
      };
    },
  };
}
