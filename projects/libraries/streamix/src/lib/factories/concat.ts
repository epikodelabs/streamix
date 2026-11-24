import { flow, type Readable } from "../atoms/atom";
import { toAsyncIterable, type PipeInput } from '../atoms/pipe';
import { raceNext } from '../utils/coordinator';

/**
 * Concatenates sources sequentially.
 *
 * `concat(a, b, c)` subscribes to `a`, yields all its values, waits for it to
 * complete, then moves to `b`, then `c`.
 *
 * - If any source errors, the concatenated atom errors and remaining sources
 *   are not processed.
 * - Sources may be atoms, streams, raw values, arrays/iterables, or Promises of those.
 *
 * @template T Value type.
 * @param sources Atoms, streams, or values (including promises) to concatenate.
 * @returns {Readable<T>} A new atom that emits values from all input sources in order.
 *
 * @example
 * const s = concat(from([1, 2]), from([3]), 4);
 * // emits: 1, 2, 3, 4
 */

export function concat<T = any>(...sources: PipeInput<T>[]): Readable<T> {
  return flow<T>(async function* (signal) {
    for (const source of sources) {
      if (signal.aborted) return;
      const iterator = toAsyncIterable(source)[Symbol.asyncIterator]() as AsyncIterator<T>;

      try {
        while (!signal.aborted) {
          // A generator parked in next() cannot observe disposal until the
          // read settles; race it with the abort signal so teardown is prompt.
          const result = await raceNext(iterator, signal);
          if (result.done) break;
          yield result.value;
        }
      } finally {
        // Attempt to close iterator early on abort or completion
        if (iterator.return) {
          try {
            await iterator.return(undefined);
          } catch {
            // ignore
          }
        }
      }
    }
  });
}
