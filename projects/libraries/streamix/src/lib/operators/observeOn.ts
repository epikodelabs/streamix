import { createOperator, DONE, NEXT, normalizeError, type Operator } from "../atoms";

/**
 * Schedules each requested source value on a JavaScript task queue.
 *
 * - `"microtask"`: `queueMicrotask`.
 * - `"macrotask"`: `setTimeout(0)`.
 * - `"idle"`: `requestIdleCallback`, falling back to `setTimeout(0)`.
 *
 * Applying the operator does not pull upstream. Each downstream `next()`
 * requests one value, and overlapping requests are served in order. Values
 * are neither prefetched nor conflated. Completion and errors follow prior
 * values; cancellation settles outstanding pulls and cancels scheduled work.
 */
export const observeOn = <T = any>(context: "microtask" | "macrotask" | "idle") => {
  return createOperator<T, T>('observeOn', function (this: Operator, source) {
    type Read = { resolve(result: IteratorResult<T>): void; reject(error: unknown): void };
    const reads: Read[] = [];
    let active: Read | undefined;
    let cancelTask: (() => void) | undefined;
    let stopped = false;
    let closing: Promise<void> | undefined;

    const closeSource = (value?: unknown): Promise<void> =>
      closing ??= Promise.resolve().then(async () => {
        try { await source.return?.(value); }
        catch { /* Preserve observeOn's best-effort cleanup contract. */ }
      });

    const stop = () => {
      stopped = true;
      try { cancelTask?.(); }
      finally {
        cancelTask = undefined;
        active?.resolve(DONE);
        active = undefined;
        for (const read of reads.splice(0)) read.resolve(DONE);
      }
    };

    const schedule = (deliver: () => void): (() => void) => {
      if (context === 'microtask') {
        queueMicrotask(deliver);
        return () => {}; // A queued microtask cannot be removed.
      }
      if (context === 'idle' && typeof requestIdleCallback === 'function') {
        const id = requestIdleCallback(deliver);
        return () => {
          if (typeof cancelIdleCallback === 'function') cancelIdleCallback(id);
        };
      }
      const id = setTimeout(deliver, 0);
      return () => clearTimeout(id);
    };

    const drain = () => {
      if (stopped || active || reads.length === 0) return;
      const read = active = reads.shift()!;
      void (async () => {
        try {
          const result = await source.next();
          if (stopped) return;
          if (result.done) {
            stop();
            return;
          }
          const value = result.value;
          cancelTask = schedule(() => {
            if (stopped || active !== read) return;
            cancelTask = undefined;
            active = undefined;
            read.resolve(NEXT(value));
            drain();
          });
        } catch (error) {
          if (stopped) return;
          active = undefined;
          read.reject(normalizeError(error));
          stop();
          void closeSource();
        }
      })();
    };

    return {
      next() {
        if (stopped) return Promise.resolve(DONE);
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          reads.push({ resolve, reject });
          drain();
        });
      },
      async return(value?: unknown) {
        stop();
        await closeSource(value);
        return DONE;
      },
      async throw(error: unknown) {
        stop();
        await closeSource();
        throw normalizeError(error);
      },
    };
  });
};
