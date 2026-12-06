import { __streamixConnectChannel, type Readable } from "@epikodelabs/streamix";

/**
 * Creates a reactive stream that emits the current screen orientation,
 * either `"portrait"` or `"landscape"`, whenever it changes.
 *
 * **Behavior:**
 * - Emits the initial orientation on start.
 * - Emits whenever the orientation changes.
 * - Starts listening on first subscriber.
 * - Stops listening when the last subscriber unsubscribes.
 * - Safe to import and subscribe in SSR (no-op).
 * - Fully compatible with async iteration.
 *
 * @returns {Readable<"portrait" | "landscape">}
 */
export function orientation(): Readable<"portrait" | "landscape"> {
  return __streamixConnectChannel<"portrait" | "landscape">((sink) => {
    let cleaned = false;
    let orientation: ScreenOrientation | null = null;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      orientation?.removeEventListener("change", emit);
      orientation = null;
    };

    const getOrientation = (): "portrait" | "landscape" => {
      if (
        typeof window === "undefined" ||
        !window.screen ||
        !window.screen.orientation
      ) {
        return "portrait";
      }

      const angle = window.screen.orientation.angle;
      return angle === 0 || angle === 180 ? "portrait" : "landscape";
    };

    const emit = async () => {
      if (cleaned) return;
      await sink.push(getOrientation());
    };

    if (typeof window === "undefined" || !window.screen) {
      return cleanup;
    }

    // If the Orientation API is unavailable, still emit a sane default once.
    if (!window.screen.orientation) {
      void emit();
      return cleanup;
    }

    orientation = window.screen.orientation;
    orientation.addEventListener("change", emit);

    void emit();

    return cleanup;
  }, { name: "orientation" });
}
