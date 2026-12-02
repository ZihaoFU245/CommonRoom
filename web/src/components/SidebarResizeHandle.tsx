import type { JSX, RefObject } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { readStorage, writeStorage } from "../api/browserStorage.ts";

const widthKey = "commonroom-sidebar-width";
const minWidth = 240;
const defaultWidth = 280;
const maxWidth = 480;
const minConversationWidth = 360;

export function SidebarResizeHandle({
  shell,
  hidden,
}: {
  shell: RefObject<HTMLDivElement>;
  hidden: boolean;
}) {
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const saved = Number(readStorage(widthKey));
    return saved >= minWidth && saved <= maxWidth
      ? Math.round(saved)
      : defaultWidth;
  });
  const [maximum, setMaximum] = useState(maxWidth);
  const width = Math.min(preferredWidth, maximum);
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => {
    const element = shell.current;
    if (!element) return;
    const measure = () =>
      setMaximum(
        Math.max(
          minWidth,
          Math.min(maxWidth, element.clientWidth - minConversationWidth),
        ),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [shell]);

  useLayoutEffect(() => {
    // Keep pointer updates local to the handle while all three surfaces reflow.
    shell.current?.style.setProperty("--sidebar-width", `${width}px`);
  }, [shell, width]);

  function resize(value: number) {
    const nextWidth = Math.max(minWidth, Math.min(maximum, Math.round(value)));
    if (nextWidth !== width) setPreferredWidth(nextWidth);
    return nextWidth;
  }

  function startDrag(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, width };
    setDragging(true);
  }

  function moveDrag(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id === event.pointerId)
      resize(start.width + event.clientX - start.x);
  }

  function endDrag(event: JSX.TargetedPointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    const endWidth =
      event.type === "pointerup"
        ? resize(start.width + event.clientX - start.x)
        : width;
    if (endWidth !== start.width) writeStorage(widthKey, String(endWidth));
  }

  function resizeFromKey(event: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    const widths: Record<string, number> = {
      ArrowLeft: width - 16,
      ArrowRight: width + 16,
      Home: minWidth,
      End: maximum,
    };
    const value = widths[event.key];
    if (typeof value !== "number") return;
    event.preventDefault();
    const nextWidth = resize(value);
    if (nextWidth !== width) writeStorage(widthKey, String(nextWidth));
  }

  return (
    <div
      class="sidebar-resizer"
      role="separator"
      hidden={hidden}
      tabIndex={0}
      aria-label="Resize sidebar"
      aria-controls="navigation"
      aria-orientation="vertical"
      aria-valuemin={minWidth}
      aria-valuemax={maximum}
      aria-valuenow={width}
      data-dragging={dragging || undefined}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={resizeFromKey}
    >
      <span class="sidebar-resizer-grip" aria-hidden="true">
        {width === minWidth ? "→" : width === maximum ? "←" : "↔"}
      </span>
    </div>
  );
}
