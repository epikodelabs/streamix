import type { Readable } from "../atoms/atom";
import type { PipeInput } from '../atoms/pipe';
import { runWithRetries } from './retry';

/**
 * Creates an atomic retrying atom that commits values only after a full
 * attempt completes successfully.
 *
 * Unlike {@link retry}, this operator buffers values produced during each
 * attempt. If an attempt fails, the buffered values are discarded and the next
 * retry starts from a clean state. When an attempt completes, its buffered
 * values are emitted downstream in order.
 *
 * This is useful when retries should preserve all-or-nothing visibility for a
 * sequence, while {@link retry} itself remains pass-through.
 *
 * @template T The type of values emitted by the source stream.
 * @param factory A factory executed for each attempt. The produced result is
 * normalized through {@link toAsyncIterable}, so it may be an atom, stream,
 * iterable, promise, or plain value.
 * @param maxRetries The maximum number of retry operations allowed. A value of
 * `0` runs a single attempt.
 * @param delay The delay window in milliseconds to pause between attempts.
 * @returns An atom that emits values only after an attempt finishes
 * successfully.
 */
export function commit<T = any>(
  factory: () => PipeInput<T>,
  maxRetries: number = 3,
  delay: number = 1000
): Readable<T> {
  return runWithRetries(() => factory(), maxRetries, delay, true);
}
