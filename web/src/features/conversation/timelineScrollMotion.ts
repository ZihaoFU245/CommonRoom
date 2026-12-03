/** Scroll to a virtual row whose measured position can change during motion. */
export class TimelineScrollMotion {
  private frame = 0;
  private target: (() => number | undefined) | null = null;
  private interrupted: (() => void) | undefined;
  private viewport: HTMLElement;
  private update: () => void;

  constructor(viewport: HTMLElement, update: () => void) {
    this.viewport = viewport;
    this.update = update;
  }

  get active(): boolean {
    return this.target !== null;
  }

  cancel(): void {
    cancelAnimationFrame(this.frame);
    this.target = null;
    const interrupted = this.interrupted;
    this.interrupted = undefined;
    interrupted?.();
  }

  /** Retain an instant restore while the new virtual window is being measured. */
  snapTo(target: () => number | undefined): void {
    this.cancel();
    this.target = target;
    let previous: number | undefined;
    let stable = 0;
    const started = performance.now();
    const settle = (now: number) => {
      const top = this.target?.();
      if (top === undefined) {
        this.cancel();
        return;
      }
      stable =
        previous !== undefined && Math.abs(top - previous) < 0.5
          ? stable + 1
          : 0;
      previous = top;
      this.viewport.scrollTop = top;
      this.update();
      if (stable >= 2 || now - started >= 300) this.cancel();
      else this.frame = requestAnimationFrame(settle);
    };
    settle(started);
  }

  scrollTo(
    target: () => number | undefined,
    complete?: () => void,
    destination?: { pending: () => boolean; cancel: () => void },
  ): void {
    this.cancel();
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reduced.matches && !destination) {
      const top = target();
      if (top !== undefined) this.viewport.scrollTop = top;
      this.update();
      complete?.();
      return;
    }
    this.target = target;
    this.interrupted = destination?.cancel;
    const duration = 300;
    let previous = performance.now();
    let elapsed = 0;
    let remaining = 1;
    const tick = (now: number) => {
      const top = this.target?.();
      if (top === undefined) {
        this.cancel();
        return;
      }
      const pending = destination?.pending() ?? false;
      // Preserve enough easing time to adjust to an excerpt that mounts or
      // unfolds near the end of the jump.
      elapsed = Math.max(
        elapsed,
        Math.min(
          elapsed + Math.max(0, now - previous),
          pending ? 180 : duration,
        ),
      );
      previous = now;
      const progress = reduced.matches && !pending ? 1 : elapsed / duration;
      const nextRemaining = (1 - progress) ** 3;
      const current = this.viewport.scrollTop;
      this.viewport.scrollTop = reduced.matches
        ? top
        : current + (top - current) * (1 - nextRemaining / remaining);
      remaining = nextRemaining;
      this.update();
      if (progress < 1) this.frame = requestAnimationFrame(tick);
      else {
        this.interrupted = undefined;
        this.cancel();
        complete?.();
      }
    };
    this.frame = requestAnimationFrame(tick);
  }
}
