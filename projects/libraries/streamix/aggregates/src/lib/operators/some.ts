import { createOperator, DONE, isPromiseLike, type MaybePromise, NEXT, type Operator } from "@epikodelabs/streamix";

/**
 * Creates a stream operator that tests if at least one value from the source stream satisfies a predicate.
 *
 * This operator consumes the source stream and applies the provided `predicate` function
 * to each value.
 * - If the `predicate` returns a truthy value for any element, the operator immediately
 * emits `true` and then completes, effectively "short-circuiting" the evaluation.
 * - If the source stream completes without the `predicate` ever returning a truthy value,
 * the operator emits `false`.
 *
 * This is a "pull-based" equivalent of `Array.prototype.some` and is useful for validating
 * data streams. The operator will emit only a single boolean value before it completes.
 * Streams that never satisfy the predicate emit `false` (including empty sources).
 *
 * @template T The type of the values in the source stream.
 * @param predicate The function to test each value. It receives the value and its index.
 * It can be synchronous or asynchronous.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const some = <T = any>(
  predicate: (value: T, index: number) => MaybePromise<boolean>
) =>
  createOperator<T, boolean>('some', function (this: Operator, source) {
    let emitted = false;
    let index = 0;
    let closed = false;

    const closeSource = async () => {
      if (closed) return;
      closed = true;
      try {
        await source.return?.();
      } catch {}
    };

    return {
      next: async () => {
        if (emitted) return DONE;

        while (true) {
          const result = await source.next();
          if (result.done) {
            emitted = true;
            return NEXT(false);
          }
          const predicateResult = predicate(result.value, index++);
          if (isPromiseLike(predicateResult) ? await predicateResult : predicateResult) {
            emitted = true;
            // Short-circuit: close the still-suspended source exactly once.
            await closeSource();
            return NEXT(true);
          }
        }
      },
      return: async () => {
        await closeSource();
        return DONE;
      },
    };
  });
