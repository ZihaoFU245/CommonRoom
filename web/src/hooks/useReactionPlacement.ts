import { useLayoutEffect, useRef } from "preact/hooks";

const preferredPickerHeight = 280;
const minimumAnchoredHeight = 156;

/** Prefer the side that can fit the expanded picker. A short viewport can
 * use space across the anchor, with the controls still reachable by scrolling. */
export function reactionPickerTop(
  panel: HTMLElement,
  top: number,
  bottom: number,
  aboveEnd: number,
  belowStart: number,
) {
  const above = Math.max(0, aboveEnd - top);
  const below = Math.max(0, bottom - belowStart);
  const opensAbove = below < preferredPickerHeight && above > below;
  const space = opensAbove ? above : below;
  const maxHeight =
    space >= minimumAnchoredHeight ? space : Math.max(0, bottom - top);
  panel.style.setProperty("--reaction-picker-height", `${maxHeight}px`);
  const height = panel.offsetHeight;
  const anchoredTop = opensAbove ? aboveEnd - height : belowStart;
  return Math.max(top, Math.min(anchoredTop, bottom - height));
}

/** Keep the picker inside the visible transcript, including while scrolling. */
export function useReactionPlacement(open: boolean) {
  const anchor = useRef<HTMLDetailsElement>(null);
  const picker = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || !anchor.current || !picker.current) return;
    const trigger = anchor.current;
    const panel = picker.current;
    const transcript = trigger.closest<HTMLElement>(".message-list");
    const viewport = window.visualViewport;
    const place = () => {
      const bounds = trigger.getBoundingClientRect();
      const clip = transcript?.getBoundingClientRect();
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportRight =
        viewportLeft + (viewport?.width ?? window.innerWidth);
      const viewportBottom =
        viewportTop + (viewport?.height ?? window.innerHeight);
      const transcriptLeft =
        clip && transcript ? clip.left + transcript.clientLeft : viewportLeft;
      const transcriptTop =
        clip && transcript ? clip.top + transcript.clientTop : viewportTop;
      const left = Math.max(viewportLeft, transcriptLeft) + 8;
      const right =
        Math.min(
          viewportRight,
          transcript ? transcriptLeft + transcript.clientWidth : viewportRight,
        ) - 8;
      const top = Math.max(viewportTop, transcriptTop) + 4;
      const bottom =
        Math.min(
          viewportBottom,
          transcript ? transcriptTop + transcript.clientHeight : viewportBottom,
        ) - 4;
      panel.style.maxWidth = `${Math.max(0, right - left)}px`;
      panel.style.left = `${Math.max(left, Math.min(bounds.left, right - panel.offsetWidth)) - bounds.left}px`;
      const nextTop = reactionPickerTop(
        panel,
        top,
        bottom,
        bounds.top - 4,
        bounds.bottom + 4,
      );
      panel.style.top = `${nextTop - bounds.top}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    if (transcript) observer.observe(transcript);
    transcript?.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer.disconnect();
      transcript?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [open]);

  return { anchor, picker };
}
