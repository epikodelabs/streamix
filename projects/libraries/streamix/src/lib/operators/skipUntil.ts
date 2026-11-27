import { createOperator, NEXT, type Operator } from "../atoms";
import type { PipeInput } from "../atoms/pipe";
import { from } from "../factories";
import { createAsyncCoordinator, createCoordinatedIterator } from "../utils";
import { asStreamixSource } from "../utils/source-protocol";

/**
 * Skip source values until a notifier emits.
 *
 * `skipUntil` suppresses (drops) source values until the provided `notifier`
 * produces its first emission. After the notifier emits, subsequent source
 * values are forwarded normally.
 *
 * Important details:
 * - Notifier completion without emission: if the notifier completes without
 *   emitting, the operator remains closed and continues to drop source values.
 * - Error propagation: errors from either the notifier or source are propagated
 *   to the output and will terminate the subscription.
 *
 * @template T Source/output value type.
 * @template N Notifier value type (ignored by this operator).
 * @param notifier A `PipeInput<N>` that opens the gate when it emits.
 * @returns An `Operator<T, T>` that drops source values until the notifier emits.
 */
export function skipUntil<T = any, N = any>(
  notifier: PipeInput<N> | Promise<N>
): Operator<T, T> {
  return createOperator<T, T>("skipUntil", function (source: AsyncIterator<T>) {
    const notifierIt = from(notifier)[Symbol.asyncIterator]();
    const SOURCE_INDEX = 0;
    const NOTIFIER_INDEX = 1;
    let captured = false;
    let backlog: WeakSet<IteratorYieldResult<T>> | undefined;
    const skipped = new WeakSet<object>();
    let gateOpened = false;

    const runner = createAsyncCoordinator<T | N>([
      source as AsyncIterator<T | N>,
      notifierIt as AsyncIterator<T | N>,
    ], {
      onValueQueued(event, result) {
        if (event.sourceIndex === SOURCE_INDEX) {
          if (backlog?.has(result as IteratorYieldResult<T>)) skipped.add(event);
        } else if (!captured) {
          // The coordinator already orders events it received before the notifier.
          // Capture values still held by the source, including conflated sources.
          backlog = asStreamixSource(source).snapshotBufferedValues?.();
          captured = true;
        }
      },
    });

    return createCoordinatedIterator<T | N, T>(runner, {
      handleEvent(event, close) {
        if (event.type === 'complete') {
          return event.sourceIndex === SOURCE_INDEX ? close() : null;
        }

        if (event.sourceIndex === NOTIFIER_INDEX) {
          if (!gateOpened) {
            gateOpened = true;
            runner.removeSource(NOTIFIER_INDEX).catch(() => {});
          }
          return null;
        }

        if (gateOpened && !skipped.has(event)) {
          return NEXT(event.value as T);
        }
        return null;
      },
    });
  });
}
