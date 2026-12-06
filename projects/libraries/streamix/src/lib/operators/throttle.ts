import { createPushOperator, normalizeError } from "../atoms";

/**
 * Creates a throttle operator that emits the first value immediately, then ignores subsequent
 * values for the specified duration. If new values arrive during the cooldown, the
 * last one is emitted after the cooldown expires (trailing emit).
 *
 * Leading and trailing emission are both always enabled; unlike some operator
 * libraries there is no configuration to disable either one. A pending
 * trailing value is flushed before the next leading value when the cooldown
 * has expired, and also flushed when the source completes. Source errors fail
 * the output after normalizing the error. Cancelling the output clears the
 * cooldown timer and discards the pending trailing value.
 *
 * @template T The type of values emitted by the source and output.
 * @param duration The throttle duration in milliseconds.
 * @returns An Operator instance that applies throttling to the source stream.
 */
export const throttle = <T = any>(duration: number) =>
  createPushOperator<T>('throttle', (source, output) => {
    let lastEmit = -Infinity; // Initialize to -Infinity to ensure the first value is always emitted as a leading value
    let pendingResult: IteratorResult<T> | undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let resolvedDuration: number | undefined = undefined;
    // Track whether the operator has been torn down so that a flushPending()
    // callback queued before cleanup fires cannot write to an
    // already-completed/aborted output.
    let aborted = false;

    const flushPending = () => {
      // Guard against firing after cleanup.
      if (aborted) {
        timer = null;
        return;
      }

      if (pendingResult !== undefined) {
        output.push(pendingResult.value);
        pendingResult = undefined;
        // After a trailing emit, the cooldown should start from now.
        lastEmit = Date.now();
      }
      timer = null;
    };

    void (async () => {
      try {
        resolvedDuration = duration;

        while (true) {
          const result = await source.next();
          if (result.done) break;
          // Cancellation may arrive while the read is in flight. Stop before
          // entering the cooldown branch: installing a fresh timer would
          // re-arm the cooldown after teardown and keep pulling the source.
          if (aborted) break;

          const now = Date.now();

          if (now - lastEmit >= resolvedDuration) {
            // A new value arrived after the cooldown. If a timer is still
            // running it means the scheduled trailing emit hasn't fired yet
            // (the event loop hadn't yielded). Flush it as a real trailing
            // emission first, then emit the new value as the next leading emit.
            if (timer) {
              clearTimeout(timer);
              timer = null;
              flushPending(); // emits pendingResult and advances lastEmit
            }
            output.push(result.value);
            lastEmit = now;
          } else {
            pendingResult = result;
            if (!timer) {
              const delay = resolvedDuration - (now - lastEmit);
              timer = setTimeout(flushPending, delay);
            }
          }
        }

        if (pendingResult !== undefined) flushPending();
      } catch (err) {
        // Normalise to Error, consistent with every other operator.
        output.fail(normalizeError(err));
      } finally {
        aborted = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (!output.disposed) output.complete();
      }
    })();

    return () => {
      aborted = true;
      if (timer) { clearTimeout(timer); timer = null; }
    };
  });
