import { NO_INITIAL_VALUE, ɵcreateDisposer, ɵobserveAtomChange, ɵwriteAtomField, type DependencySource, type Subscription } from '@epikodelabs/streamix';

/** @internal Sentinel identity retained for previously compiled components. */
export const ɵsxNoInitialValue = NO_INITIAL_VALUE;

/** @internal Writes an atom and returns the expression's assigned value. */
function writeValue<T, const V extends NoInfer<T>>(source: { set(value: T): void }, value: V): V {
  source.set(value);
  return value;
}

/** @internal Writer installed on components with lowered event assignments. */
export const ɵsxWriteValue = Object.assign(writeValue, { field: ɵwriteAtomField });

/** Pending framework values are undefined; the core sentinel is never view data. */
export function viewValue<T>(value: T): T {
  return value === NO_INITIAL_VALUE ? undefined as T : value;
}

/**
 * Retained emission of a completed source. `.value` deliberately throws after
 * disposal; `safeValue` keeps the final emission (including an explicit
 * undefined). Foreign sources without `safeValue` have no retained value.
 */
function lastSourceValue(source: DependencySource<unknown>): unknown {
  if (!("safeValue" in source)) return undefined;
  if ((source as { readonly hasValue?: unknown }).hasValue === false) return undefined;
  try {
    return viewValue((source as { readonly safeValue: unknown }).safeValue);
  } catch {
    return undefined;
  }
}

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

/**
 * Framework delivery contract, shared with the React and Vue adapters: a
 * failed source read delivers its error through Angular's ErrorHandler,
 * pending reads stay undefined, and a completed source (`disposed` without
 * an error) keeps its last emission — completion is never failure.
 */
export type SxSourceState =
  | { status: "value"; value: unknown }
  | { status: "pending" }
  | { status: "completed" }
  | { status: "failed"; error: unknown };

export function readSourceState(source: DependencySource<unknown>): SxSourceState {
  // `disposed && error !== undefined` is the only failure discriminator for a
  // terminated atom; a disposed atom without an error completed normally.
  const disposed = (source as { disposed?: unknown }).disposed === true;
  const storedError = (source as { error?: unknown }).error;
  if (disposed && storedError !== undefined) return { status: "failed", error: storedError };
  if (disposed) return { status: "completed" };
  try {
    // Reading computes a lazy derived. A pending read throws PendingAtomError,
    // which is state, not failure.
    const value = source.value;
    return value === NO_INITIAL_VALUE ? { status: "pending" } : { status: "value", value };
  } catch (error) {
    const currentError = (source as { error?: unknown }).error;
    if (currentError !== undefined) return { status: "failed", error: currentError };
    if ((source as { hasValue?: unknown }).hasValue === false) return { status: "pending" };
    return { status: "failed", error: storedError !== undefined ? storedError : error };
  }
}

function sourcesReady(sources: readonly DependencySource<unknown>[]): boolean {
  let ready = true;
  for (const source of sources) {
    const state = readSourceState(source);
    if (state.status === "failed") throw state.error;
    if (state.status === "pending" || (state.status === "completed" &&
        (source as { hasValue?: unknown }).hasValue === false)) ready = false;
  }
  return ready;
}

/** Evaluates a compiled expression once all dependencies have a value. */
export function readViewExpression<T>(sources: readonly DependencySource<unknown>[], read: () => T): T {
  return sourcesReady(sources) ? viewValue(read()) : undefined as T;
}

/** @internal Reads used by generated Angular setup and template fallbacks. */
export const ɵsxViewSource = {
  ready: sourcesReady,
  read<T>(source: DependencySource<T>): T {
    const state = readSourceState(source);
    if (state.status === "failed") throw state.error;
    if (state.status === "completed") return lastSourceValue(source) as T;
    return (state.status === "value" ? state.value : undefined) as T;
  },
};
