import { createOperator, DONE, isPromiseLike, type MaybePromise, NEXT, type Operator } from "../atoms";
import { normalizeError } from "../atoms";
import { toAsyncIterable, type PipeInput } from "../atoms/pipe";

/**
 * Creates a stream operator that catches errors from the source stream and handles them.
 *
 * This operator listens for errors from the upstream source. When the first error is
 * caught, it invokes a provided `handler` callback and then completes on the following
 * pull, preventing the error from propagating further down the pipeline.
 *
 * - **Error Handling:** The `handler` is executed only for the first error encountered.
 * - **Recovery:** When the handler returns a stream, promise, value, or iterable,
 *   that fallback is consumed and its values are emitted in place of the failed
 *   source. Returning `undefined` (or a `Promise<void>`) keeps the
 *   side-effect-and-complete behavior: no value is emitted for the suppressed error.
 * - **Completion:** After the handler or fallback finishes, the operator completes.
 * - **Subsequent Errors:** Any errors from the fallback will be re-thrown.
 *
 * This is useful for error-handling strategies that clean up and terminate, or
 * that recover with a fallback stream.
 *
 * @example
 * ```ts
 * // Side-effect and complete: no value replaces the failed source.
 * pipe(source, catchError(error => report(error)));
 *
 * // Recover with a fallback stream or a promise of one.
 * pipe(source, catchError(() => from([1, 2, 3])));
 * pipe(source, catchError(async error => loadReplacement(error)));
 * ```
 *
 * @template T The type of the values emitted by the stream.
 * @param handler The function to call when an error is caught. It may return a
 * fallback {@link PipeInput}, `void`, or a promise of either. A thrown or
 * rejected handler fails the output; a fallback that errors also fails the
 * output, and the handler is never invoked again for that subscription.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export const catchError = <T = any>(
  handler: (error: any) => MaybePromise<void | PipeInput<T>> = () => {}
) =>
  createOperator<T, T>('catchError', function (this: Operator, source) {
    let errorCaughtAndHandled = false;
    let completed = false;
    let fallback: AsyncIterator<T> | undefined;

    const pullFallback = async (): Promise<IteratorResult<T>> => {
      const result = await fallback!.next();
      if (result.done) {
        completed = true;
        fallback = undefined;
        return DONE;
      }
      return NEXT(result.value);
    };

    return {
      next: async () => {
        if (completed) {
          return DONE;
        }

        if (fallback) {
          return pullFallback();
        }

        try {
          const result = await source.next();
          if (result.done) {
            completed = true;
            return DONE;
          }

          return NEXT(result.value);
        } catch (error) {
          const normalizedError = normalizeError(error);
          if (!errorCaughtAndHandled) {
            errorCaughtAndHandled = true;
            const handlerResult = handler(normalizedError);
            const recovered = isPromiseLike(handlerResult) ? await handlerResult : handlerResult;
            if (recovered === undefined) {
              completed = true;
              return DONE;
            }
            fallback = toAsyncIterable(recovered as PipeInput<T>)[Symbol.asyncIterator]();
            return pullFallback();
          }

          throw normalizedError;
        }
      },
      async return(value?: any) {
        completed = true;
        const closing = fallback;
        fallback = undefined;
        try { await closing?.return?.(); } finally { await source.return?.(value); }
        return DONE;
      },
    };
  });
