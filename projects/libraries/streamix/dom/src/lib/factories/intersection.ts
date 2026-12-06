import {
  __streamixConnectChannel,
  type Readable,
} from "@epikodelabs/streamix";

/**
 * Creates a reactive stream that emits `true` when a given element enters
 * the viewport and `false` when it leaves.
 *
 * This stream is a wrapper around the `IntersectionObserver` API and is useful
 * for lazy loading, visibility tracking, and viewport-aware effects.
 *
 * **Behavior:**
 * - Reads the element and options once on first subscription.
 * - Emits the current intersection state whenever it changes.
 * - Starts observing on first subscriber.
 * - Stops observing when the last subscriber unsubscribes.
 * - If the element temporarily leaves the DOM (e.g. framework list recycling),
 *   observation pauses and resumes when it is re-attached.
 * - While detached, the last emitted state is retained: no synthetic `false`
 *   is emitted. The observer's next callback after re-attachment corrects the
 *   value if the intersection state changed meanwhile.
 * - Safe to import and subscribe in SSR (no-op).
 * - Fully compatible with async iteration.
 *
 * The first emission is a synchronous heuristic that checks the viewport rect
 * only; it ignores `options.root`, `rootMargin`, and horizontal position. The
 * `IntersectionObserver` corrects the value on its first callback (next frame).
 *
 * @param element The DOM element to observe.
 * @param options Optional IntersectionObserver options.
 * @returns {Readable<boolean>} An atom emitting intersection state.
 */
export function intersection(
  element: Element,
  options?: IntersectionObserverInit
): Readable<boolean> {
  return __streamixConnectChannel<boolean>((sink) => {
    let cleaned = false;
    let io: IntersectionObserver | null = null;
    let mo: MutationObserver | null = null;
    let lastValue: boolean | undefined;
    let hasEmitted = false;
    let paused = false;

    const emit = async (value: boolean) => {
      if (cleaned || value === lastValue) return;
      lastValue = value;
      hasEmitted = true;
      await sink.push(value);
    };

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;

      try {
        io?.disconnect();
      } catch {}
      try {
        mo?.disconnect();
      } catch {}

      io = null;
      mo = null;
      lastValue = undefined;
      hasEmitted = false;
    };

    if (
      typeof IntersectionObserver === "undefined" ||
      typeof document === "undefined"
    ) {
      return cleanup;
    }

    void (async () => {
      const el = element ?? null;
      const resolvedOptions = options;

      if (cleaned || !el) {
        return;
      }

      const computeInitial = (target: Element): boolean => {
        const viewport = target.ownerDocument.defaultView;
        if (!viewport) return false;
        const rect = target.getBoundingClientRect();
        return rect.top < viewport.innerHeight && rect.bottom > 0;
      };

      const observe = () => {
        io?.disconnect();
        io = new IntersectionObserver(async (entries) => {
          await emit(entries[0]?.isIntersecting ?? false);
        }, resolvedOptions);
        io.observe(el);
      };

      observe();

      if (!hasEmitted) {
        void emit(computeInitial(el));
      }

      if (typeof MutationObserver !== "undefined") {
        let roots = new Set<Node>();
        const watchConnectivity = () => {
          const next = new Set<Node>([el.ownerDocument]);
          let root = el.getRootNode();
          while ('host' in root) {
            next.add(root);
            root = (root as ShadowRoot).host.getRootNode();
          }
          if (roots.size === next.size && [...next].every(target => roots.has(target))) return;
          roots = next;
          mo?.disconnect();
          for (const target of roots) mo?.observe(target, { childList: true, subtree: true });
        };
        mo = new MutationObserver(() => {
          if (cleaned) return;

          if (!el.isConnected) {
            // The element left the DOM (a framework may detach and re-attach
            // it, e.g. list recycling). Pause observation instead of tearing
            // the shared source down while subscribers are still attached.
            if (!paused) {
              paused = true;
              try { io?.disconnect(); } catch {}
            }
            return;
          }

          watchConnectivity();
          if (paused) {
            paused = false;
            observe();
          }
        });
        watchConnectivity();
      }
    })();

    return cleanup;
  }, { name: "intersection" });
}
