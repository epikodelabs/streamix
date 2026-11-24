import { createOperator, DONE, isPromiseLike, type Operator } from "../atoms";

/**
 * Creates a stream operator that emits only the values at the specified indices from a source stream.
 *
 * This operator takes an `indexIterator` (which can be a synchronous or asynchronous iterator
 * of numbers) and uses it to determine which values from the source stream should be emitted.
 * It acts as a positional filter: each source value is inspected once, and if its zero-based
 * index matches the next index yielded by `indexIterator`, that value is emitted. No buffering
 * of past values occurs. If the iterator completes, the operator completes regardless of
 * remaining source values.
 *
 * @template T The type of the values in the source and output streams.
 * @param indexIterator An iterator or async iterator that provides the zero-based indices
 * of the elements to be emitted.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const select = <T = any>(
  indexIterator: Iterator<number> | AsyncIterator<number>
) =>
  createOperator<T, T>("select", function (this: Operator, source) {
    let closed = false;
    let closing: Promise<void> | undefined;
    const pending = new Set<() => void>();
    function close(): Promise<void> {
      closed = true;
      return closing ??= Promise.resolve().then(async () => {
        await source.return?.();
      });
    }

    async function* generator() {
      let currentIndex = 0;
      try {
        let target = indexIterator.next();
        while (!closed) {
          if (!isPromiseLike(target) && target.done) break;
          // Start the source pull synchronously so a hot atom is subscribed
          // before the consumer can write more values in the same turn.
          const result = await source.next();
          if (closed || result.done) break;
          const index = await target;
          if (closed || index.done) break;

          if (currentIndex++ === index.value) {
            yield result.value;
            if (!closed) target = indexIterator.next();
          }
        }
      } finally {
        await close();
      }
    }

    const iterator = generator();
    return {
      next() {
        if (closed) return Promise.resolve(DONE);
        const pull = Promise.withResolvers<IteratorResult<T>>();
        const cancel = () => pull.resolve(DONE);
        pending.add(cancel);
        void iterator.next().then(pull.resolve, pull.reject).finally(() => pending.delete(cancel));
        return pull.promise;
      },
      throw: error => iterator.throw(error),
      async return(value?: unknown) {
        for (const cancel of pending) cancel();
        pending.clear();
        const cleanup = close();
        void iterator.return().catch(() => {});
        await cleanup;
        return { done: true, value };
      },
    };
  });
