import { createOperator, DONE, type Operator } from "../atoms";
import type { PipeInput } from "../atoms/pipe";
import { from } from "../factories";
import { createAsyncCoordinator, createCoordinatedIterator } from "../utils";

/**
 * Buffers values from the source iterator until the notifier emits.
 * Once the notifier emits, the buffered values are flushed as an array.
 *
 * Source completion flushes any remaining buffer and completes the output.
 * Notifier completion does not complete the output; buffering continues until
 * the source completes. Errors from either input fail the output. Cancelling
 * the output discards the pending buffer.
 *
 * @template T Type of values emitted by the source iterator.
 * @template N Type of values emitted by the notifier stream (ignored).
 * @param {Stream<N>} notifier - Stream whose emissions trigger buffer flush.
 * @returns {Operator<T, T[]>} A streamix operator that collects values into arrays
 *   and emits them whenever the notifier emits or the source completes.
 */
export const bufferUntil = <T = any, N = any>(notifier: PipeInput<N>) =>
  createOperator<T, T[]>("bufferUntil", function (this: Operator, source: AsyncIterator<T>) {
    const notifierIt = from(notifier)[Symbol.asyncIterator]();
    const runner = createAsyncCoordinator<T | N>([
      source as AsyncIterator<T | N>,
      notifierIt as AsyncIterator<T | N>
    ]);

    let buffer: T[] = [];
    let sourceCompleted = false;

    const flushBuffer = (): IteratorResult<T[]> => {
      if (buffer.length === 0) return DONE;
      const values = buffer;
      buffer = [];
      return { value: values, done: false };
    };

    return createCoordinatedIterator<T | N, T[]>(runner, {
      onClose: () => {
        buffer = [];
      },
      beforePull: () => (sourceCompleted && buffer.length === 0 ? DONE : null),
      onRunnerDone: () => {
        sourceCompleted = true;
        return flushBuffer();
      },
      handleEvent(event, close) {
        if (event.type === "complete") {
          if (event.sourceIndex === 0) {
            sourceCompleted = true;
            const result = buffer.length > 0 ? flushBuffer() : DONE;
            close();
            return result;
          }
          return null;
        }

        if (event.sourceIndex === 0) {
          buffer.push(event.value as T);
        } else if (buffer.length > 0) {
          return flushBuffer();
        }
        return null;
      },
      hasBufferedEvents: () => buffer.length > 0 || (runner.hasBufferedEvents?.() ?? false),
      isTerminal: () => sourceCompleted,
    });
  });
