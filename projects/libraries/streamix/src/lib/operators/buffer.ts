import { createPushOperator } from "../atoms";
import { timer } from "../factories";
import { normalizeError } from "../atoms";

/**
 * Buffers values from the source stream and emits them as arrays every `period` milliseconds.
 *
 * Windows that contain no values are not emitted: a silent period produces no
 * empty-array emission. (RxJS `bufferTime` emits `[]` for empty windows; use
 * the flush timing itself only if you do not rely on empty windows.)
 *
 * When the source completes, values buffered since the last flush are emitted
 * immediately as a final array and the output completes; the operator does not
 * wait for the next period. Source errors fail the output and discard the
 * pending buffer. Cancelling the output discards the pending buffer, and the
 * interval timer stops with the operator.
 *
 * @template T The type of the values in the source stream.
 * @param period Time in milliseconds between each buffer flush.
 * @returns An Operator instance for use in a stream's `pipe` method.
 */
export function buffer<T>(period: number) {
  return createPushOperator<T, T[]>("buffer", (source, output) => {
    let buf: IteratorResult<T>[] = [];

    let aborted = false;

    const flush = () => {
      if (buf.length === 0) return;

      const values = buf.map((e) => e.value!);
      output.push(values);
      buf = [];
    };

    let unsubscribe: any;
    let pendingIntervalUnsubscribe = false;

    const requestIntervalUnsubscribe = (): void => {
      if (unsubscribe) {
        const sub = unsubscribe;
        unsubscribe = undefined;
        sub();
        return;
      }
      pendingIntervalUnsubscribe = true;
    };

    const cleanup = () => {
      requestIntervalUnsubscribe();
    };

    unsubscribe = timer(period, period).subscribe(() => flush());

    if (pendingIntervalUnsubscribe) {
      requestIntervalUnsubscribe();
    }

    void (async () => {
      try {
        while (true) {
          const result = await source.next();
          if (aborted) return;
          if (result.done) break;

          buf.push(result);
        }
        flush();
        output.complete();
      } catch (err) {
        if (!aborted) output.fail(normalizeError(err));
      } finally {
        buf = [];
        if (!aborted) cleanup();
      }
    })();

    return () => {
      aborted = true;
      cleanup();
      buf = [];
    };
  });
}
