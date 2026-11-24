import { createOperator, DONE, isPromiseLike, type MaybePromise, NEXT, type Operator } from '@epikodelabs/streamix';

/**
 * Creates a stream operator that emits the smallest value produced by the source stream.
 *
 * This terminal operator consumes every value, retaining the minimum seen so far as the stream progresses.
 * A comparator may be provided to customize how values are ordered (asynchronous comparators are supported).
 * Once the source completes, the minimum is emitted exactly once; empty sources result in `DONE` without emission.
 * With the default comparator, a `NaN` input keeps the result `NaN` regardless of its position. A custom comparator controls NaN ordering.
 * If it returns NaN (for example, from subtraction), the current result is retained.
 *
 * @template T The type of the values in the source stream.
 * @param comparator Optional comparison function. It should return a negative number when `a < b`, zero when equal,
 * and a positive number when `a > b`. Defaults to the `<` operator.
 * @returns An `Operator` instance usable in a stream's `pipe` method.
 */
export const min = <T = any>(
  comparator?: (a: T, b: T) => MaybePromise<number>
) =>
  createOperator<T, T>("min", function (this: Operator, source) {
    let minValue: T | undefined;
    let hasMin = false;
    let emitted = false;

    return {
      next: async () => {
        if (emitted) return DONE;

        while (true) {
          const result = await source.next();

          if (result.done) {
            emitted = true;
            if (hasMin) {
              return NEXT(minValue!);
            }
            return DONE;
          }

          const value = result.value;

          if (!hasMin) {
            minValue = value;
            hasMin = true;
            continue;
          }

          if (
            !comparator &&
            typeof value === "number" &&
            typeof minValue === "number" &&
            (Number.isNaN(value) || Number.isNaN(minValue))
          ) {
            // Any NaN keeps the result NaN regardless of input order.
            minValue = NaN as unknown as T;
            continue;
          }

          const cmpResult = comparator ? comparator(value, minValue!) : (value < minValue! ? -1 : 1);
          const cmp = isPromiseLike(cmpResult) ? await cmpResult : cmpResult;

          if (cmp < 0) {
            minValue = value;
          }
        }
      },
    };
  });
