import type { MaybePromise, Operator } from "../atoms";
import { createOperator, DONE } from "../atoms";
import type { PipeInput } from "../atoms/pipe";
import { from } from "../factories";
import { createAsyncPushable } from "../utils";
import { normalizeError } from "../atoms";
import { SwitchingInnerExecution } from "../runtime/inner-execution";
import { prepareProjection, projectedIterator } from "../runtime/projected-inner";
import { isAsyncIterable } from "../utils/helpers";
import { asStreamixSource, type SyncPoll } from "../utils/source-protocol";
import { trackOperatorExecution } from "../runtime/introspection-hooks";
import { __streamixBeginLifetime, type StreamixLifetimeSpan, __streamixOperatorExecution } from "../runtime/introspection-hooks";

/**
 * Transforms each value from the source stream into a new inner stream, promise, or array,
 * and emits values only from the most recently created inner stream.
 *
 * When a new value is emitted from the source, the previous inner stream (if any) is cancelled
 * and unsubscribed, and a new inner stream is created using the `project` function. Only values
 * from the latest inner stream are emitted to the output. If the projected value is a {@link MaybePromise<R>} or array,
 * it is normalized to a stream.
 *
 * If the source completes and there is no active inner stream, the output completes. If an error occurs
 * in the source, the projection function, or the inner stream, the output emits an error and completes.
 *
 * @typeParam T - The type of values emitted by the source stream.
 * @typeParam R - The type of values emitted by the projected inner streams.
 * @param project - A function that receives each value and index from the source stream and returns a stream, a {@link MaybePromise<R>}, or array of values to be emitted.
 * @returns An operator function that can be applied to a stream, emitting values from the most recent inner stream created by the projection function.
 *
 * @example
 * ```ts
 * // For each number, start a new timer stream and emit its ticks, cancelling the previous timer.
 * pipe(source, switchMap(n => timerStream(n)))
 * ```
 */
export function switchMap<T = any, R = any>(
  project: (value: T, index: number) => MaybePromise<PipeInput<R>>
) {
  return createOperator<T, R>("switchMap", function (this: Operator, source) {
    const output = createAsyncPushable<R>();
    const execution = new SwitchingInnerExecution<R>();
    let inputCompleted = false;
    let index = 0;
    let stopped = false;
    let lifetime: StreamixLifetimeSpan | undefined;
    let stopReady: (() => void) | undefined;
    let readinessStopped = false;

    const stopSourceReadiness = () => {
      readinessStopped = true;
      const unsubscribe = stopReady;
      stopReady = undefined;
      try { unsubscribe?.(); } catch { /* Best-effort cleanup. */ }
    };

    const checkComplete = () => {
      if (!stopped && inputCompleted && !execution.active) {
        stopped = true;
        stopSourceReadiness();
        output.dispose();
      }
    };

    const completeInput = () => {
      inputCompleted = true;
      stopSourceReadiness();
      checkComplete();
    };

    const fail = (error: unknown) => {
      if (stopped) return;
      stopped = true;
      stopSourceReadiness();
      lifetime?.finish('error');
      void execution.close(source);
      output.fail(normalizeError(error));
    };

    const consumeInner = (generation: number, inner: MaybePromise<PipeInput<R>>) => {
      let iterator: AsyncIterator<R>;
      try {
        // Preserve a cancellable iterable's return() directly: wrapping it in an
        // async generator can defer cancellation until its pending next() settles.
        iterator = projectedIterator(inner, value => isAsyncIterable(value)
          ? value[Symbol.asyncIterator]()
          : from<R>(value)[Symbol.asyncIterator]());
        __streamixOperatorExecution(this, iterator);
        iterator = trackOperatorExecution(iterator, `${this.name ?? 'switchMap'}.inner`);
      } catch (error) {
        fail(error);
        return;
      }
      if (!execution.attach(generation, iterator)) return;
      const span = lifetime;
      void (async () => {
        try {
          while (execution.isCurrent(generation)) {
            const item = await iterator.next();
            if (!execution.isCurrent(generation)) break;
            if (item.done) { span?.finish('complete'); break; }
            span?.output();
            output.push(item.value);
          }
        } catch (error) {
          if (execution.isCurrent(generation)) fail(error);
        } finally {
          execution.release(generation, iterator);
          if (execution.isCurrent(generation)) checkComplete();
        }
      })();
    };

    const processOuterValue = (value: T) => {
      lifetime?.finish('cancel');
      lifetime = __streamixBeginLifetime(this);
      lifetime?.start();
      const generation = execution.advance();
      if (!execution.isCurrent(generation)) return;
      try {
        prepareProjection(execution.disposal, () => project(value, index++), projected => {
          if (!execution.isCurrent(generation)) return false;
          consumeInner(generation, projected);
          return true;
        });
      } catch (error) {
        fail(error);
        return;
      }
    };

    const sourceView = asStreamixSource(source);
    const pollSync = sourceView.pollSync;
    if (typeof pollSync === 'function' && sourceView.onReady) {
      const drain = () => {
        while (!stopped && !inputCompleted) {
          let poll: SyncPoll<T>;
          try { poll = pollSync.call(source); }
          catch (error) { fail(error); return; }
          if (poll.status === 'unavailable') return;
          const item = poll.result;
          if (item.done) {
            completeInput();
            return;
          }
          processOuterValue(item.value);
        }
      };
      try {
        const unsubscribe = sourceView.onReady(drain);
        // A source may signal completion synchronously while registering.
        if (readinessStopped) unsubscribe();
        else stopReady = unsubscribe;
        drain();
      } catch (error) { fail(error); }
    } else {
      void (async () => {
        try {
          while (!stopped) {
            // Drain synchronous bursts before yielding to inner work, while
            // retaining async pull when polling cannot produce an event.
            const poll = pollSync?.call(source);
            const item = poll?.status === 'available' ? poll.result : await source.next();
            if (stopped) break;
            if (item.done) { completeInput(); break; }
            processOuterValue(item.value);
          }
        } catch (error) { fail(error); }
      })();
    }

    const baseReturn = output.return?.bind(output);
    const baseThrow = output.throw!.bind(output);
    output.return = async () => {
      stopped = true;
      stopSourceReadiness();
      lifetime?.finish('cancel');
      const completion = baseReturn?.();
      await execution.close(source);
      return completion ?? DONE;
    };
    output.throw = async (error: unknown) => {
      stopped = true;
      stopSourceReadiness();
      lifetime?.finish('error');
      const failure = normalizeError(error);
      const result = baseThrow(failure);
      void result.catch(() => {});
      await execution.close(source);
      return result;
    };
    return output;
  });
}
