import { createPushOperator } from "../atoms";
import { normalizeError } from "../atoms";

/**
 * Creates a stream operator that emits the most recent value from the source stream
 * at a fixed periodic interval.
 *
 * The sampling interval starts when the operator is applied and runs
 * independently of source arrival times; values that arrive between ticks are
 * coalesced into the next tick, and a tick with no new value emits nothing.
 * Source completion flushes a pending latest value immediately, then
 * completes. Source errors fail the output. Cancelling the output discards the
 * pending value and stops the interval.
 *
 * @template T The type of the values in the source and output streams.
 * @param period The time in milliseconds between each emission.
 * @returns An Operator instance for use in a stream's `pipe` method.
 */
export const sample = <T = any>(period: number) =>
  createPushOperator<T>('sample', (source, output) => {
    let lastValue: T | undefined;
    let hasValue = false;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let resolvedPeriod: number | undefined = undefined;
    let aborted = false;

    const emit = () => {
      if (hasValue) {
        output.push(lastValue!);
        hasValue = false;
      }
    };

    const startSampling = () => {
      if (resolvedPeriod === undefined) return;
      intervalId = setInterval(emit, resolvedPeriod);
    };

    const stopSampling = () => {
      if (intervalId !== null) clearInterval(intervalId);
      intervalId = null;
    };

    void (async () => {
      try {
        resolvedPeriod = period;
        startSampling();

        while (true) {
          const result = await source.next();
          if (aborted || result.done) break;

          lastValue = result.value;
          hasValue = true;
        }

        // Emit the last value if pending when source completes.
        if (!aborted) emit();
      } catch (err) {
        if (!aborted) output.fail(normalizeError(err));
      } finally {
        stopSampling();
        if (!aborted && !output.disposed) output.complete();
      }
    })();

    return () => {
      aborted = true;
      lastValue = undefined;
      hasValue = false;
      stopSampling();
    };
  });
