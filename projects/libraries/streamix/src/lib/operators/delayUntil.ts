import {
  Readable,
  createOperator,
  DONE,
  NEXT,
  type Operator
} from "../atoms";
import { from } from "../factories";
import { createAsyncCoordinator, createCoordinatedIterator } from "../utils";

/**
 * Delay values from the source until a notifier emits.
 *
 * This operator buffers every value produced by the source stream and releases
 * them only after the provided `notifier` produces its first emission. After the
 * notifier emits, the operator flushes the buffered values and forwards all
 * subsequent source values immediately.
 *
 * Important semantics:
 * - Buffering: values are buffered until the notifier emits, then flushed in order
 * - Notifier completion without emission: if the notifier completes without
 *   emitting, the gate can never open. Buffered values are discarded, the
 *   source is torn down, and the operator completes immediately.
 * - Error propagation: any error from the notifier or source is propagated to
 *   the output (the operator records the error and terminates the output
 *   iterator accordingly).
 *
 * Use-cases:
 * - Delay producing values until an initialization step completes (e.g. wait
 *   for a connection or configuration event).
 * - Gate values until user interaction or external readiness signal occurs.
 *
 * @template T Source/output value type.
 * @template N Notifier value type (ignored by this operator).
 * @param notifier A `Readable<N>` or `Promise<N>` that gates the source.
 * @returns An `Operator<T, T>` that can be used in a stream pipeline.
 */
export function delayUntil<T = any, N = any>(
  notifier: Readable<N> | Promise<N>
): Operator<T, T> {
  return createOperator<T, T>("delayUntil", function (source: AsyncIterator<T>) {
    const notifierIt = from(notifier)[Symbol.asyncIterator]();
    const runner = createAsyncCoordinator<T | N>([
      notifierIt as AsyncIterator<T | N>,
      source as AsyncIterator<T | N>
    ]);
    const NOTIFIER_INDEX = 0;
    const SOURCE_INDEX = 1;

    const buffer: T[] = [];
    let gateOpened = false;
    let sourceCompleted = false;

    const flushOne = (): IteratorResult<T> | null => {
      if (!gateOpened || buffer.length === 0) return null;
      return NEXT(buffer.shift()!);
    };

    return createCoordinatedIterator<T | N, T>(runner, {
      onClose: () => {
        buffer.length = 0;
      },
      beforePull: () => {
        const flushed = flushOne();
        if (flushed) return flushed;
        if (sourceCompleted && gateOpened && buffer.length === 0) {
          return DONE;
        }
        return null;
      },
      onRunnerDone: () => (flushOne() ?? DONE),
      handleEvent(event, close) {
        if (event.type === 'complete') {
          if (event.sourceIndex === SOURCE_INDEX) {
            sourceCompleted = true;
            return null;
          }
          if (!gateOpened) {
            buffer.length = 0;
            return close();
          }
          return null;
        }

        if (event.sourceIndex === SOURCE_INDEX) {
          if (gateOpened) return NEXT(event.value as T);
          buffer.push(event.value as T);
          return null;
        }

        if (!gateOpened) {
          gateOpened = true;
          runner.removeSource(NOTIFIER_INDEX).catch(() => {});
          return flushOne();
        }
        return null;
      },
      // Held values count even while the gate prevents their delivery.
      hasBufferedEvents: () => buffer.length > 0 || (runner.hasBufferedEvents?.() ?? false),
      isTerminal: () => sourceCompleted && gateOpened,
    });
  });
}
