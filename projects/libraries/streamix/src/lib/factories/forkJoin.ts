import { flow, type Readable } from "../atoms/atom";
import { openIterators, type PipeInput } from '../atoms/pipe';
import { createAsyncCoordinator, raceNext } from "../utils";
import { normalizeError } from "../atoms";

/**
 * Waits for all sources to complete and emits an array of their last values.
 *
 * This is similar to RxJS `forkJoin`:
 * - Each source is consumed fully.
 * - The output emits exactly once (an array of the last value from each source)
 *   and then completes.
 * - If any source errors, the output errors.
 * - If any source completes without emitting a value, `forkJoin` errors.
 *   This is deliberate and differs from frameworks that complete empty in the
 *   same situation.
 * - An empty source list (`forkJoin()` or `forkJoin([])`) completes without
 *   emitting a value; that is not an error.
 *
 * Sources may be atoms, streams, or plain values (including promises).
 *
 * @template R A tuple type representing the last values emitted by each source.
 * @param sources Atoms, streams, or values (including promises) to join.
 * @returns An atom that emits a single array of last values.
 *
 * @example
 * const s = forkJoin(from([1, 2]), from([10]));
 * // emits: [2, 10]
 */
export function forkJoin<R extends readonly unknown[] = any[]>(
  ...sources: { [K in keyof R]: PipeInput<R[K]> }
): Readable<R >;

/**
 * Overload that accepts an array/tuple of sources.
 *
 * @template R
 * @param sources Tuple/array of sources.
 * @returns An atom that emits a single array of last values.
 */
export function forkJoin<R extends readonly unknown[] = any[]>(
  sources: { [K in keyof R]: PipeInput<R[K]> }
): Readable<R >;

/**
 * Implementation signature.
 *
 * This implementation supports both `forkJoin(a, b, c)` and `forkJoin([a, b, c])`.
 */
export function forkJoin<R extends readonly unknown[] = any[]>(
  ...sources: any[]
): Readable<R > {
  return flow<R >(async function* (signal) {
    const normalizedSources = sources.length === 1 && Array.isArray(sources[0]) ? sources[0] : sources;

    // No sources: complete without emitting (RxJS forkJoin returns EMPTY for
    // an empty source list rather than emitting `[]`).
    if (normalizedSources.length === 0) return;

    const results = new Array(normalizedSources.length);
    const hasValue = new Array(normalizedSources.length).fill(false);
    const iterators = openIterators<R[number]>(normalizedSources);

    const coordinator = createAsyncCoordinator<R[number]>(iterators);
    let completedCount = 0;

    try {
      while (completedCount < iterators.length && !signal.aborted) {
        const next = await raceNext(coordinator, signal);
        if (next.done) break;

        const event = next.value;
        if (event.type === "error") {
          throw normalizeError(event.error);
        }

        if (event.type === "value") {
          hasValue[event.sourceIndex] = true;
          results[event.sourceIndex] = event.value;
          continue;
        }

        completedCount++;
        if (!hasValue[event.sourceIndex]) {
          throw new Error(`forkJoin: source at index ${event.sourceIndex} completed without emitting any value`);
        }
      }

      if (!signal.aborted && completedCount === iterators.length) {
        yield results as unknown as R;
      }
    } finally {
      await coordinator.return?.();
    }
  });
}
