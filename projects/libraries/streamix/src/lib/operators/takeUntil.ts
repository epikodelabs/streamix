import { createOperator, NEXT, type Operator } from "../atoms";
import type { PipeInput } from "../atoms/pipe";
import { from } from "../factories";
import { createAsyncCoordinator, createCoordinatedIterator } from "../utils";

/**
 * Take values from the source until a notifier emits.
 *
 * This operator forwards values from the source stream until the notifier
 * emits its first value. Once the notifier emits, the operator completes
 * immediately and unsubscribes from the source.
 *
 * Important semantics:
 * - If notifier emits before any source values, no source values are emitted
 * - If the notifier completes without ever emitting, the operator keeps
 *   mirroring the source (only an emission triggers the stop)
 * - If source completes before notifier emits, operator completes normally
 * - Errors from either source or notifier are propagated
 *
 * @template T Source/output value type.
 * @template N Notifier value type (ignored by this operator).
 * @param notifier A `PipeInput<N>` that signals when to stop taking.
 * @returns An `Operator<T, T>` that can be used in a stream pipeline.
 */
export function takeUntil<T = any, N = any>(
  notifier: PipeInput<N> | Promise<N>
): Operator<T, T> {
  return createOperator<T, T>("takeUntil", function (source: AsyncIterator<T>) {
    const notifierIt = from(notifier)[Symbol.asyncIterator]();
    // Subscribe/drain the notifier first. If both sides already have a
    // synchronous value available (for example two stateful Atoms), takeUntil
    // must observe the notifier before subscribing to the source.
    const runner = createAsyncCoordinator<T | N>([
      notifierIt as AsyncIterator<T | N>,
      source as AsyncIterator<T | N>
    ]);
    const SOURCE_INDEX = 1;

    return createCoordinatedIterator<T | N, T>(runner, {
      handleEvent(event, close) {
        if (event.type === 'complete') {
          return event.sourceIndex === SOURCE_INDEX ? close() : null;
        }
        return event.sourceIndex === SOURCE_INDEX ? NEXT(event.value as T) : close();
      },
    });
  });
}
