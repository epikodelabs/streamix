import { __streamixConnectChannel, type Readable } from "@epikodelabs/streamix";

/**
 * Creates a reactive stream that emits the time delta (in milliseconds) between
 * consecutive animation frames.
 *
 * This stream is driven by `requestAnimationFrame` when available, with a
 * timer-based fallback in browsers that lack RAF. The environment policy is
 * explicit: the stream runs only in browser-like hosts (`window` and
 * `document` present) and is a no-op everywhere else. Node provides
 * `performance` and - on modern versions - a global `requestAnimationFrame`,
 * so capability probing alone would start a frame loop during SSR and keep
 * the server process alive.
 *
 * **Behavior:**
 * - A shared RAF loop starts when the first subscriber subscribes.
 * - Emits the delta between consecutive frames.
 * - Stops the RAF loop when the last subscriber unsubscribes.
 * - Safe to import and subscribe in SSR (no-op).
 * - Fully compatible with async iteration.
 *
 * @returns {Readable<number>} An atom emitting frame-to-frame time deltas.
 */
export function animationFrame(): Readable<number> {
  return __streamixConnectChannel<number>((sink) => {
    let cleaned = false;
    // Declared before the SSR guard: `cleanup` closes over these bindings, so
    // they must be initialized before `cleanup` can ever run (a TDZ access
    // would otherwise throw in non-browser environments).
    let rafId: number | null = null;
    let cancelFrame: ((id: any) => void) | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (rafId !== null) {
        cancelFrame?.(rafId);
        rafId = null;
      }
      cancelFrame = null;
    };

    // Browser-like host gate: the DOM element base class exists only where a
    // frame loop is meaningful. Capability probing (performance/RAF) cannot
    // serve as the gate because modern Node provides both, which would start
    // a frame loop during SSR and keep the server process alive.
    if (typeof Element === "undefined") {
      return cleanup;
    }

    const hasRaf = typeof globalThis.requestAnimationFrame === "function";

    let lastTime = 0;

    const raf: (cb: FrameRequestCallback) => number =
      hasRaf
        ? globalThis.requestAnimationFrame.bind(globalThis)
        : ((cb: FrameRequestCallback) =>
            globalThis.setTimeout(
              () => cb(globalThis.performance.now()),
              16
            )) as unknown as (cb: FrameRequestCallback) => number;

    // Pick the corresponding cancellation function.
    // Prefer `cancelAnimationFrame` when RAF is used, but fall back to `clearTimeout`
    // for environments where RAF is timer-based or cancelAnimationFrame is missing.
    if (hasRaf && typeof (globalThis as any).cancelAnimationFrame === "function") {
      cancelFrame = (globalThis as any).cancelAnimationFrame.bind(globalThis);
    } else {
      cancelFrame = globalThis.clearTimeout.bind(globalThis);
    }

    const emit = async (value: number) => {
      if (cleaned) return;
      await sink.push(value);
    };

    const tick = async (now: number) => {
      if (cleaned) return;

      // Some RAF polyfills can provide non-monotonic timestamps; clamp to 0.
      // Also treat the first tick as a 0-delta frame.
      let delta = 0;
      if (lastTime > 0 && now >= lastTime) {
        delta = now - lastTime;
      }
      if (now >= lastTime) {
        lastTime = now;
      }

      await emit(delta);
      if (cleaned) return;
      rafId = raf(tick);
    };

    lastTime = 0;
    rafId = raf(tick);

    return cleanup;
  }, { name: "animationFrame" });
}
