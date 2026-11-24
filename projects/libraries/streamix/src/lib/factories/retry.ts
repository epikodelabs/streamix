import { flow, type Readable } from "../atoms/atom";
import { toAsyncIterable, type PipeInput } from '../atoms/pipe';
import { raceNext } from '../utils/coordinator';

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
  return flow<T>(async function* (signal) {
    let retryCount = 0;
    let lastError: Error | null = null;

    while (!signal.aborted && retryCount <= maxRetries) {
      let iterator: AsyncIterator<T> | null = null;

      try {
        let produced: PipeInput<T>;
        try {
          produced = factory(signal);
        } catch (factoryError) {
          throw factoryError instanceof Error ? factoryError : new Error(String(factoryError));
        }

        const source = toAsyncIterable(produced);
        iterator = source[Symbol.asyncIterator]() as AsyncIterator<T>;

        while (true) {
          const next = await raceNext(iterator, signal);
          if (next.done || signal.aborted) break;

          yield next.value;
        }

        lastError = null;
        break;
      } catch (error) {
        if (signal.aborted) {
          break;
        }

        lastError = error instanceof Error ? error : new Error(String(error));
        retryCount++;

        if (retryCount <= maxRetries && delay !== undefined && delay > 0) {
          try {
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => {
                clearTimeout(id);
                reject(new Error("Aborted"));
              };

              const id = setTimeout(() => {
                signal?.removeEventListener("abort", onAbort);
                resolve();
              }, delay);

              signal.addEventListener("abort", onAbort, { once: true });
            });
          } catch {
            break;
          }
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
