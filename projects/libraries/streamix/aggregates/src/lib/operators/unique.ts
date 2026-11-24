import { createOperator, DONE, isPromiseLike, type MaybePromise, NEXT, type Operator } from "@epikodelabs/streamix";

/**
 * Creates a stream operator that emits only distinct values from the source stream.
 *
 * This operator maintains an internal set of values or keys that it has already emitted.
 * For each new value from the source, it checks if it has been seen before. If not,
 * the value is emitted and added to the set; otherwise, it is skipped.
 *
 * The uniqueness check can be based on the value itself or on a key derived from
 * the value using a provided `keySelector` function. This makes it ideal for de-duplicating
 * streams of primitive values or complex objects.
 * Duplicate values are dropped quietly, so the operator may emit fewer values than the source.
 * It retains one key per distinct value or selected key until the subscription ends.
 * Memory can grow without bound on an infinite stream with unbounded key cardinality.
 *
 * @template T The type of the values in the source stream.
 * @template K The type of the key used for comparison.
 * @param keySelector An optional function to derive a unique key from each value and its zero-based source index.
 * If not provided, the values themselves are used for comparison.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const unique = <T = any, K = any>(
  keySelector?: (value: T, index: number) => MaybePromise<K>
) =>
  createOperator<T, T>("unique", function (this: Operator, source) {
    const seen = new Set<K | T>();

    let index = 0;

    return {
      next: async () => {
        while (true) {
          const result = await source.next();

          if (result.done) {
            return DONE;
          }

          const currentIndex = index++;
          const selectedKey = keySelector ? keySelector(result.value, currentIndex) : result.value;
          const key = isPromiseLike(selectedKey) ? await selectedKey : selectedKey;

          if (!seen.has(key)) {
            seen.add(key);
            return NEXT(result.value);
          }
        }
      }
    };
  });
