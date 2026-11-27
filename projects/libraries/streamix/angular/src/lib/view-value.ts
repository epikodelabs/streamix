import {
  NO_INITIAL_VALUE,
  type ɵSourceState,
  ɵcompletedSourceValue,
  ɵcreateDisposer,
  ɵobserveAtomChange,
  ɵreadSourceState,
  ɵviewValue,
  ɵwriteAtomField,
  type DependencySource,
  type Subscription,
} from '@epikodelabs/streamix';

/** @internal Sentinel identity retained for previously compiled components. */
export const ɵsxNoInitialValue = NO_INITIAL_VALUE;

/** @internal Writer installed on components with lowered event assignments. */
export const ɵsxWriteValue = Object.assign(
  <T, const V extends NoInfer<T>>(source: { set(value: T): void }, value: V): V => {
    source.set(value);
    return value;
  },
  { field: ɵwriteAtomField },
);

/** Pending framework values are undefined; the core sentinel is never view data. */
export { ɵviewValue as viewValue, ɵreadSourceState as readSourceState };
export type SxSourceState = ɵSourceState;

/**
 * Subscribes to a source's failures when it exposes the atom error channel.
 * Foreign sources without onError return undefined: they have no failure
 * notification, and their failed reads are delivered where they are read.
 */
export function subscribeSourceError(
  source: DependencySource<unknown>,
  handler: (error: unknown) => void,
  recover: () => void,
): Subscription | undefined {
  const errorSource = source as DependencySource<unknown> & {
    readonly error?: unknown;
    onError?(handler: (error: unknown) => void): Subscription;
  };
  if (typeof errorSource.onError !== 'function') return undefined;
  let storedFailure = false;
  const failures = errorSource.onError(error => {
    storedFailure = error !== undefined && errorSource.error === error;
    handler(error);
  });
  const recovery = ɵobserveAtomChange(source, () => {
    if (!storedFailure || errorSource.error !== undefined) return;
    storedFailure = false;
    recover();
  });
  return combineSubscriptions(failures, recovery);
}

/** Combines value and error subscriptions into one teardown. */
export function combineSubscriptions(...subscriptions: (Subscription | undefined)[]): Subscription {
  const live = subscriptions.filter((subscription): subscription is Subscription => subscription !== undefined);
  const combined = ɵcreateDisposer(queue => {
    for (const subscription of live) queue.run(subscription);
  });
  return Object.assign(combined, {
    get unsubscribed(): boolean {
      return live.every(subscription => subscription.unsubscribed);
    },
  });
}

function sourcesReady(sources: readonly DependencySource<unknown>[]): boolean {
  let ready = true;
  for (const source of sources) {
    const state = ɵreadSourceState(source);
    if (state.status === "failed") throw state.error;
    if (state.status === "pending" || (state.status === "completed" &&
        (source as { hasValue?: unknown }).hasValue === false)) ready = false;
  }
  return ready;
}

/** Evaluates a compiled expression once all dependencies have a value. */
export function readViewExpression<T>(sources: readonly DependencySource<unknown>[], read: () => T): T {
  return sourcesReady(sources) ? ɵviewValue(read()) : undefined as T;
}

/** @internal Reads used by generated Angular setup and template fallbacks. */
export const ɵsxViewSource = {
  ready: sourcesReady,
  read<T = any>(source: DependencySource<T>): T {
    const state = ɵreadSourceState(source);
    if (state.status === "failed") throw state.error;
    if (state.status === "completed") return ɵcompletedSourceValue(source).value as T;
    return (state.status === "value" ? state.value : undefined) as T;
  },
};
