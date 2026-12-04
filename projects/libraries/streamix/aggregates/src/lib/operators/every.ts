import { createOperator, DONE, isPromiseLike, type MaybePromise, NEXT, type Operator } from "@epikodelabs/streamix";

/**
 * Creates a stream operator that tests if all values from the source stream satisfy a predicate.
 *
 * This operator consumes the source stream and applies the provided `predicate` function
 * to each value.
 * - If the `predicate` returns a truthy value for every element until the source stream
 * completes, the operator emits `true`.
 * - If the `predicate` returns a falsy value for any element, the operator immediately
 * emits `false` and then completes, effectively "short-circuiting" the evaluation.
 *
 * This is a "pull-based" equivalent of `Array.prototype.every` and is useful for validating
 * data streams. The operator will emit only a single boolean value before it completes.
 * When the stream completes without emitting any items, it still emits `true`.
 *
 * @template T The type of the values in the source stream.
 * @param predicate The function to test each value. It receives the value and its index.
 * It can be synchronous or asynchronous.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const every = <T = any>(
  predicate: (value: T, index: number) => MaybePromise<boolean>
) =>
  createOperator<T, boolean>("every", function (this: Operator, source) {
    let index = 0;
    let emitted = false;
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
            return NEXT(true);
          }
          const predicateResult = predicate(result.value, index++);
          const passes = isPromiseLike(predicateResult) ? await predicateResult : predicateResult;
          if (!passes) {
            emitted = true;
            // Short-circuit: close the still-suspended source exactly once.
            await closeSource();
            return NEXT(false);
          }
        }
      },
      return: async () => {
        await closeSource();
        return DONE;
      },
    };
  });
