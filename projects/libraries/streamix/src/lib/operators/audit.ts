import { createPushOperator } from "../atoms";
import { normalizeError } from "../atoms";

/**
 * Creates a stream operator that emits the latest value from the source stream
 * at most once per specified duration.
 *
 * Each incoming value is stored as the "latest"; a timer emits that latest value
 * when the duration elapses. Values that arrive between timer ticks and are
 * superseded before the timer fires are simply not emitted.
 *
 * Source completion flushes a pending latest value immediately instead of
 * waiting for the timer, then completes. Source errors fail the output and
 * discard the pending value. Cancelling the output discards the pending value
 * and clears the timer.
 *
 * @template T The type of the values in the stream.
 * @param duration The time in milliseconds to wait before emitting the latest value.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const audit = <T = any>(duration: number) =>
  createPushOperator<T>('audit', (source, output) => {
    let bufferedResult: IteratorResult<T> | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let resolvedDuration: number | undefined;
    let completed = false;
    let aborted = false;

    const flush = () => {
      if (aborted || !bufferedResult) return;

      // Flush can also run on completion while the timer is still scheduled;
      // cancel it so no stray timer outlives the stream.
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }

      output.push(bufferedResult.value!);

      bufferedResult = undefined;
      timerId = undefined;

      if (completed) output.complete();
    };

    const startTimer = () => {
      if (resolvedDuration === undefined || timerId !== undefined) return;
      timerId = setTimeout(flush, resolvedDuration);
    };

    void (async () => {
      try {
        resolvedDuration = duration;

        while (true) {
          const result = await source.next();
          if (aborted) break;

          if (result.done) {
            completed = true;
            if (bufferedResult) flush();
            break;
          }

          bufferedResult = result;
          startTimer();
        }
      } catch (err) {
        if (!aborted) output.fail(normalizeError(err));
      } finally {
        if (timerId) { clearTimeout(timerId); timerId = undefined; }
        if (!aborted && !output.disposed) output.complete();
      }
    })();

    return () => {
      // Cancellation must not flush the buffered value on the eventual
      // done read; only natural completion does.
      aborted = true;
      bufferedResult = undefined;
      if (timerId) { clearTimeout(timerId); timerId = undefined; }
    };
  });
