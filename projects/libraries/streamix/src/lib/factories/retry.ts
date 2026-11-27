import { flow, normalizeError, type Readable } from "../atoms/atom";
import { toAsyncIterable, type PipeInput } from '../atoms/pipe';
import { raceNext } from '../utils/coordinator';

/** Shared retry-loop engine used by both streaming `retry()` and buffered `commit()`. */
export function runWithRetries<T>(
  factory: (signal: AbortSignal) => PipeInput<T>,
  maxRetries: number,
  delay: number,
  buffered: boolean,
): Readable<T> {
  return flow<T>(async function* (signal) {
    let retryCount = 0;
    let lastError: Error | null = null;

    while (!signal.aborted && retryCount <= maxRetries) {
      let iterator: AsyncIterator<T> | null = null;

      try {
        const produced = factory(signal);
        const source = toAsyncIterable(produced);
        iterator = source[Symbol.asyncIterator]() as AsyncIterator<T>;

        const batch: T[] | null = buffered ? [] : null;
        while (!signal.aborted) {
          const next = await (buffered ? iterator.next() : raceNext(iterator, signal));
          if (next.done || signal.aborted) break;
          if (batch) batch.push(next.value);
          else yield next.value;
        }

        if (signal.aborted) return;
        if (batch) yield* batch;
        lastError = null;
        break;
      } catch (error) {
        if (signal.aborted) break;

        lastError = normalizeError(error);
        retryCount++;

        if (retryCount <= maxRetries && delay !== undefined && delay > 0) {
          await new Promise<void>(resolve => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, delay);
            signal.addEventListener("abort", finish, { once: true });
          });
        }
      } finally {
        if (iterator?.return) {
          try {
            await iterator.return(undefined);
          } catch {
            // Suppress secondary exceptions to protect the core error trace
          }
        }
      }
    }

    if (lastError && !signal.aborted) {
      throw lastError;
    }
  });
}

/**
 * Creates an atom that subscribes to a source factory and retries the entire sequence on error.
 *
 * Values are yielded as each attempt produces them. If an attempt fails after emitting some values,
 * those values stay visible downstream and the operator restarts the factory for the next attempt.
 *
 * @template T - The type of values emitted by the source stream.
 * @param factory - A factory function given the cancellation signal on every attempt.
 * @param maxRetries - The maximum number of retry operations allowed. A value of 0 runs a single attempt.
 * @param delay - The delay window in milliseconds to pause between attempts.
 * @returns An atom that retries the sequence factory after errors.
 */
export function retry<T = any>(
  factory: (signal: AbortSignal) => PipeInput<T>,
  maxRetries: number = 3,
  delay: number = 1000
): Readable<T> {
  return runWithRetries(factory, maxRetries, delay, false);
}
