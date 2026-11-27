import { createOperator, DONE, isPromiseLike, NEXT, type MaybePromise, type Operator } from "../atoms";

/**
 * Buffers values while the provided predicate returns `true`.
 *
 * The predicate is evaluated for each incoming value against the *current* buffer (before the value is added).
 * If it resolves to `true`, the value is appended to the current buffer. If it resolves to `false`, the current
 * buffer is flushed and a new buffer is started with the incoming value.
 *
 * When the source completes, any remaining buffered values are emitted automatically.
 *
 * @template T Source value type.
 * @param predicate Function invoked for each value to decide whether the value should remain in the current buffer.
 * Receives the incoming value, the index, and the current buffer (before pushing the value). It may return a promise.
 */
export const bufferWhile = <T>(
  predicate: (value: T, index: number, buffer: T[]) => MaybePromise<boolean>
) =>
  createOperator<T, T[]>("bufferWhile", function (this: Operator, source) {
    let completed = false;
    let index = 0;

    const buffer: T[] = [];

    const flushBuffer = (): IteratorResult<T[]> => NEXT(buffer.splice(0));

    const iterator: AsyncIterator<any> = {
      next: async () => {
        if (completed) {
          return buffer.length > 0 ? flushBuffer() : DONE;
        }

        while (true) {
          const result = await source.next();
          if (result.done) {
            completed = true;
            return buffer.length > 0 ? flushBuffer() : DONE;
          }

          const values = buffer.slice();
          const predicateResult = predicate(result.value, index++, values);
          const shouldKeep = isPromiseLike(predicateResult) ? await predicateResult : predicateResult;

          // Always start a buffer with the first value.
          if (buffer.length === 0 || shouldKeep) {
            buffer.push(result.value);
            continue;
          }

          // Boundary: flush the current buffer and start a new one with this value.
          const flushed = flushBuffer();
          buffer.push(result.value);
          return flushed;
        }
      },
    };

    return iterator;
  });
