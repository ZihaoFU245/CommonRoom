export const touchControls = "(hover: none) and (pointer: coarse)";
// Short touch viewports keep the phone layout in landscape.
export const mobileLayout = `(max-width: 700px), ${touchControls} and (max-height: 500px)`;

/** Reserve the edges for browser history gestures and leave pinch zoom native. */
export function canSwipeInPage(x: number) {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0;
  const right = left + (viewport?.width ?? window.innerWidth);
  return (!viewport || viewport.scale === 1) && x > left + 24 && x < right - 24;
}

/** Leave jitter and ambiguous diagonal motion undecided. */
export function rowSwipeAxis(dx: number, dy: number) {
  const horizontal = Math.abs(dx);
  const vertical = Math.abs(dy);
  if (horizontal >= 24 && horizontal >= vertical * 1.5) return "horizontal";
  if (vertical >= 24 && vertical >= horizontal * 1.25) return "vertical";
  return undefined;
}

const textInputTypes = new Set([
  "email",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "url",
]);
let lastPointerWasTouch = false;

export function prefersManualTextInput() {
  return (
    lastPointerWasTouch ||
    matchMedia(`(max-width: 700px), ${touchControls}`).matches
  );
}

/** Remember the input used on hybrids where the primary pointer may be a mouse. */
export function trackFocusInput() {
  const root = document.documentElement;
  const update = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    lastPointerWasTouch = event.pointerType === "touch";
    root.toggleAttribute("data-touch-input", lastPointerWasTouch);
  };
  const restoreHover = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && root.hasAttribute("data-touch-input"))
      root.removeAttribute("data-touch-input");
  };
  document.addEventListener("pointerdown", update, {
    capture: true,
    passive: true,
  });
  document.addEventListener("pointermove", restoreHover, { passive: true });
  return () => {
    document.removeEventListener("pointerdown", update, true);
    document.removeEventListener("pointermove", restoreHover);
    root.removeAttribute("data-touch-input");
    lastPointerWasTouch = false;
  };
}

/** Programmatic focus keeps touch and compact text entry opt-in. */
export function focusControl(
  element: HTMLElement | null | undefined,
  {
    allowTextEntry = false,
    ...options
  }: FocusOptions & { allowTextEntry?: boolean } = {},
) {
  if (!element) return false;
  const editable =
    element.isContentEditable ||
    (element instanceof HTMLTextAreaElement && !element.readOnly) ||
    (element instanceof HTMLInputElement &&
      !element.readOnly &&
      textInputTypes.has(element.type));
  if (editable && !allowTextEntry && prefersManualTextInput()) return false;
  element.focus(options);
  return true;
}
