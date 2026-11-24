import { DONE, isPromiseLike, type MaybePromise } from '../atoms/operator';
import type { PipeInput } from '../atoms/pipe';
import type { ɵDisposalQueue } from '../utils/disposal';
import { isAsyncIterable, isIterable } from '../utils/helpers';

/** Reserves ownership before calling a projector that may synchronously cancel its consumer. */
export function prepareProjection<T>(
  disposal: ɵDisposalQueue,
  project: () => MaybePromise<PipeInput<T>>,
  publish: (value: MaybePromise<PipeInput<T>>) => boolean,
): void {
  const preparation = Promise.withResolvers<void>();
  disposal.track(preparation.promise);
  try {
    const projected = project();
    if (!publish(projected)) {
      if (isPromiseLike(projected)) void closeUnpublishedProjection(projected);
      else {
        preparation.resolve(closeUnpublishedProjection(projected));
        return;
      }
    }
    preparation.resolve();
  } catch (error) {
    preparation.resolve();
    throw error;
  }
}

/**
 * An unresolved projection has no acquired iterator to await on cancellation.
 * If it later produces an iterable, close it without pulling from it.
 */
export function projectedIterator<T>(
  projected: MaybePromise<PipeInput<T>>,
  open: (value: MaybePromise<PipeInput<T>>) => AsyncIterator<T>,
): AsyncIterator<T> {
  if (!isPromiseLike(projected)) return open(projected);

  const ready = Promise.resolve(projected);
  let resolved = false;
  // Observe early settlement without exposing a rejection to an idle consumer.
  void ready.then(() => { resolved = true; }, () => {});
  const cancelled = Promise.withResolvers<void>();
  let iterator: AsyncIterator<T> | undefined;
  let closing: Promise<unknown> | undefined;

  return {
    async next() {
      if (!iterator && !closing) await Promise.race([ready, cancelled.promise]);
      if (closing) return DONE;
      return (iterator ??= open(ready)).next();
    },
    async return(value?: unknown) {
      if (!closing) {
        cancelled.resolve();
        if (iterator) {
          closing = Promise.resolve().then(() => iterator?.return?.());
        } else {
          const discarded = closeUnpublishedProjection(ready);
          closing = resolved ? discarded : Promise.resolve();
        }
      }
      await closing;
      return { done: true, value };
    },
  };
}

async function closeUnpublishedProjection<T>(projected: MaybePromise<PipeInput<T>>): Promise<void> {
  try {
    const value = await projected;
    if (isAsyncIterable(value)) {
      await value[Symbol.asyncIterator]().return?.();
    } else if (typeof value !== 'string' && isIterable(value)) {
      await value[Symbol.iterator]().return?.();
    }
  } catch { /* A discarded projection cannot replace the consumer's terminal result. */ }
}
