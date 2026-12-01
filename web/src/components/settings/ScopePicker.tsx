import type { AutoAnimationPlugin } from "@formkit/auto-animate";
import { controlMotion } from "../../features/preferences/motion.ts";
import { focusControl } from "../../features/preferences/inputFocus.ts";
import { useEvent } from "../../hooks/useEvent.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useSettingsMotion } from "../../hooks/useSettingsMotion.ts";

export function focusSettingsControl(
  event: JSX.TargetedMouseEvent<HTMLButtonElement>,
) {
  if (event.button !== 0) return;
  // macOS Safari can focus the surrounding dialog instead of a clicked button,
  // causing the outside-focus listener to dismiss the menu before activation.
  event.preventDefault();
  focusControl(event.currentTarget, { preventScroll: true });
}

export function Chevron() {
  return (
    <svg class="name-color-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m4 6 4 4 4-4" />
    </svg>
  );
}

// A closed dialog has zero-size measurements. Never replay those dimensions
// onto the trigger when its viewport popup first opens.
const popupMotion: AutoAnimationPlugin = (element, action) =>
  new KeyframeEffect(
    element,
    action === "remain"
      ? []
      : action === "add"
        ? [
            { opacity: 0, transform: "scale(.98)" },
            { opacity: 1, transform: "scale(1)" },
          ]
        : [{ opacity: 1 }, { opacity: 0 }],
    {
      ...controlMotion,
      duration: action === "remain" ? 0 : controlMotion.duration,
    },
  );

export function useSettingsMenu(viewportPopup = false) {
  const [open, setOpen] = useState(false);
  const container = useSettingsMotion<HTMLDivElement>(
    viewportPopup ? popupMotion : undefined,
  );
  const toggle = useRef<HTMLButtonElement>(null);
  const close = useEvent((restoreFocus = false) => {
    // AutoAnimate can retain an earlier exiting popup while a new one opens.
    const panel = container.current?.querySelector<HTMLElement>(
      "[data-name-popup]:not([inert])",
    );
    panel?.setAttribute("inert", "");
    if (
      viewportPopup &&
      panel &&
      typeof panel.hidePopover === "function" &&
      panel.matches(":popover-open")
    )
      panel.hidePopover();
    setOpen(false);
    if (restoreFocus) focusControl(toggle.current);
  });
  // Position and focus the popup before its entrance animation is painted.
  useLayoutEffect(() => {
    if (!open) return;
    const panel = container.current?.querySelector<HTMLElement>(
      "[data-name-popup]:not([inert])",
    );
    const anchor = container.current?.getBoundingClientRect();
    const viewport = window.visualViewport;
    const place = () => {
      if (!panel) return;
      const anchor = toggle.current?.getBoundingClientRect();
      if (!anchor) return;
      const bounds = viewportPopup
        ? undefined
        : container.current
            ?.closest(".settings-content, .conversation-info-scroll")
            ?.getBoundingClientRect();
      const top = viewportPopup
        ? (viewport?.offsetTop ?? 0) + 8
        : Math.max(bounds?.top ?? 0, 0) + 6;
      const bottom = viewportPopup
        ? (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight) - 8
        : Math.min(bounds?.bottom ?? innerHeight, innerHeight) - 6;
      const below = bottom - anchor.bottom - 6;
      const above = anchor.top - top - 6;
      const upward = panel.scrollHeight > below && above > below;
      panel.dataset["side"] = upward ? "top" : "bottom";
      panel.style.maxHeight = `${Math.max(0, Math.min(upward ? above : below, viewportPopup ? 320 : 256))}px`;
      if (viewportPopup) {
        const left = (viewport?.offsetLeft ?? 0) + 8;
        const width = Math.min(
          anchor.width,
          (viewport?.width ?? innerWidth) - 16,
        );
        panel.style.width = `${width}px`;
        panel.style.left = `${Math.max(left, Math.min(anchor.left, left + (viewport?.width ?? innerWidth) - 16 - width))}px`;
        panel.style.top = `${Math.max(top, upward ? anchor.top - 6 - panel.getBoundingClientRect().height : anchor.bottom + 6)}px`;
      }
    };
    const dialog = container.current?.closest("dialog");
    const overflow = dialog?.style.overflow;
    if (panel && anchor && viewportPopup) {
      panel.dataset["viewport"] = "";
      if (typeof panel.showPopover === "function") {
        panel.setAttribute("popover", "manual");
        panel.showPopover();
      } else if (dialog) {
        // Chrome 114 fallback: a fixed descendant needs the dialog overflow visible.
        dialog.style.overflow = "visible";
      }
    }
    place();
    const selected =
      panel?.querySelector<HTMLButtonElement>(
        '[aria-selected="true"], [aria-pressed="true"]',
      ) ?? panel?.querySelector<HTMLButtonElement>("button");
    focusControl(selected, { preventScroll: true });
    if (panel && selected)
      panel.scrollTop = Math.max(
        0,
        selected.offsetTop - panel.clientHeight / 2,
      );
    const outside = (event: Event) => {
      if (
        event.target instanceof Node &&
        !container.current?.contains(event.target)
      )
        close();
    };
    const scroll = (event: Event) => {
      if (!(event.target instanceof Node) || !panel?.contains(event.target))
        place();
    };
    if (viewportPopup) {
      window.addEventListener("resize", place);
      window.addEventListener("scroll", scroll, true);
      viewport?.addEventListener("resize", place);
      viewport?.addEventListener("scroll", place);
    }
    const dialogClose = () => {
      // A queued close event can arrive after the dialog was reopened.
      if (!dialog?.open) close();
    };
    dialog?.addEventListener("close", dialogClose);
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      dialog?.removeEventListener("close", dialogClose);
      if (dialog && overflow !== undefined) dialog.style.overflow = overflow;
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", scroll, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
      if (
        panel &&
        typeof panel.hidePopover === "function" &&
        panel.matches(":popover-open")
      )
        panel.hidePopover();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open, close, container, viewportPopup]);
  return {
    open,
    container,
    toggle,
    close,
    toggleOpen: () => (open ? close() : setOpen(true)),
    show: () => setOpen(true),
  };
}

interface Scope {
  id: string | null;
  label: string;
}
export function ScopePicker({
  id,
  label,
  labelId,
  scopes,
  selected,
  saving,
  onChoose,
}: {
  id: string;
  label: string;
  labelId?: string;
  scopes: Scope[];
  selected: Scope;
  saving: boolean;
  onChoose: (id: string | null) => void;
}) {
  const menu = useSettingsMenu(true);
  const search = useRef({ text: "", time: 0 });
  return (
    <div class="name-color-control" ref={menu.container}>
      <button
        id={id}
        type="button"
        class="name-color-toggle name-scope-toggle"
        ref={menu.toggle}
        aria-haspopup="listbox"
        aria-expanded={menu.open}
        aria-controls={`${id}s`}
        aria-label={labelId ? undefined : label}
        aria-labelledby={labelId ? `${labelId} ${id}-value` : undefined}
        disabled={saving}
        onMouseDown={focusSettingsControl}
        onClick={menu.toggleOpen}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            menu.show();
          }
        }}
      >
        <span id={`${id}-value`} title={selected.label}>
          {selected.label}
        </span>
        <Chevron />
      </button>
      {menu.open && (
        <div
          id={`${id}s`}
          data-name-popup
          class="name-scope-options"
          role="listbox"
          aria-label={labelId ? undefined : label}
          aria-labelledby={labelId}
          onKeyDown={(event) => {
            const options = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                '[role="option"]',
              ),
            );
            const index = options.findIndex(
              (option) => option === document.activeElement,
            );
            let next: HTMLButtonElement | undefined;
            switch (event.key) {
              case "Escape":
                event.preventDefault();
                event.stopPropagation();
                menu.close(true);
                return;
              case "ArrowDown":
                next = options.at((index + 1) % options.length);
                break;
              case "ArrowUp":
                next = options.at(
                  (index - 1 + options.length) % options.length,
                );
                break;
              case "Home":
                next = options[0];
                break;
              case "End":
                next = options.at(-1);
                break;
              case "Tab":
                menu.close(true);
                return;
              default: {
                if (
                  event.key.length !== 1 ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.altKey ||
                  event.key === " "
                )
                  return;
                const now = performance.now();
                search.current = {
                  text:
                    (now - search.current.time < 700
                      ? search.current.text
                      : "") + event.key.toLocaleLowerCase(),
                  time: now,
                };
                next = options.find((option) =>
                  option.textContent
                    ?.trim()
                    .toLocaleLowerCase()
                    .startsWith(search.current.text),
                );
              }
            }
            if (next) {
              event.preventDefault();
              focusControl(next);
            }
          }}
        >
          {scopes.map((scope) => (
            <button
              key={scope.id ?? "global"}
              type="button"
              class="name-scope-option"
              role="option"
              tabIndex={scope.id === selected.id ? 0 : -1}
              aria-selected={scope.id === selected.id}
              onMouseDown={focusSettingsControl}
              onClick={() => {
                onChoose(scope.id);
                menu.close(true);
              }}
            >
              <span title={scope.label}>{scope.label}</span>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="m3 8 3 3 7-7" />
              </svg>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
