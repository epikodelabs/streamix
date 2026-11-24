import { createOperator, DONE, NEXT, type Operator } from "../atoms";

/**
 * Creates a stream operator that emits only the first `count` values from the source stream
 * and then completes.
 *
 * This operator is a powerful tool for controlling the length of a stream. It consumes values
 * from the source one by one, and as long as the total number of values emitted is less than
 * `count`, it passes them through to the output. Once the count is reached, it stops
 * processing the source and signals completion to its downstream consumers. This is especially
 * useful for managing finite segments of large or infinite streams.
 *
 * @template T The type of the values in the source and output streams.
 * @param count The maximum number of values to take. Non-positive integers take no values. Infinity applies no limit.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const take = <T = any>(count: number) => {
  if (count !== Infinity && !Number.isInteger(count) && count !== -Infinity) {
    throw new RangeError('take count must be an integer or Infinity');
  }
  return createOperator<T, T>("take", function (this: Operator, source) {
    let emitted = 0;
    let done = false;

    return {
      next: async (): Promise<IteratorResult<T>> => {
        if (done) {
          return DONE;
        }

        // Covers count <= 0 and post-limit pulls: close the source without
        // requesting another value.
        if (emitted >= count) {
          done = true;
          try {
            await source.return?.();
          } catch {}
          return DONE;
        }

        const result = await source.next();
        if (result.done) {
          done = true;
          return DONE;
        }

        emitted++;
        if (emitted >= count) {
          // The count is satisfied by this value: complete immediately instead
          // of pulling (and discarding) one more value from the source.
          done = true;
          try {
            await source.return?.();
          } catch {}
        }

        return NEXT(result.value);
      }
    };
  });
};
