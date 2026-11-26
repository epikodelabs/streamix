import {
  customRef,
  getCurrentScope,
  type ShallowRef,
} from 'vue';
import type {
  DependencySource,
  Subscription,
} from '@epikodelabs/streamix';
import { NO_INITIAL_VALUE, ɵcreateDisposer, ɵobserveAtomChange } from '@epikodelabs/streamix';
import {
  ɵrecordStreamixDevtoolsWrite,
  recordStreamixDevtoolsEvent,
} from './devtools';
import { registerVueDisposal } from './ssr-disposal';

type Disposable = { dispose(): void | Promise<void> };
type ErrorSource = {
  onError(handler: (error: unknown) => void): Subscription;
};

/**
 * Read-only Vue ref returned by {@link useIterable}.
 *
 * Streamix owns the value. Vue only tracks reads and invalidates dependents
 * when the Streamix source emits.
 */
export type IterableRef<T> = Readonly<ShallowRef<T>>;

/** A manually owned Vue bridge for code outside a Vue effect scope. */
export interface IterableBridge<T> {
  readonly ref: IterableRef<T>;
  /** Stops the Streamix subscription or iterator. Safe to call more than once. */
  dispose(): Promise<void>;
}

function isDependencySource<T>(source: unknown): source is DependencySource<T> {
  if ((typeof source !== 'object' && typeof source !== 'function') || source === null) {
    return false;
  }

  const candidate = source as Partial<DependencySource<T>>;
  return 'value' in candidate && typeof candidate.subscribe === 'function';
}

function isAsyncIterable<T>(source: unknown): source is AsyncIterable<T> {
  if ((typeof source !== 'object' && typeof source !== 'function') || source === null) {
    return false;
  }

  return typeof (source as AsyncIterable<T>)[Symbol.asyncIterator] === 'function';
}

function isDisposable(source: unknown): source is Disposable {
  return (
    (typeof source === 'object' || typeof source === 'function') &&
    source !== null &&
    typeof (source as Partial<Disposable>).dispose === 'function'
  );
}

function isErrorSource(source: unknown): source is ErrorSource {
  return (
    (typeof source === 'object' || typeof source === 'function') &&
    source !== null &&
    typeof (source as Partial<ErrorSource>).onError === 'function'
  );
}

function requireEffectScope(api: string): void {
  if (!getCurrentScope()) {
    throw new Error(
      `${api} must run inside Vue setup() or an active effectScope(). ` +
      'Use createIterableBridge() and call dispose() for manually owned usage.',
    );
  }
}

function readonlyBridgeRef<T>(read: () => T): {
  ref: IterableRef<T>;
  invalidate(): void;
} {
  let invalidate = () => {};

  const ref = customRef<T>((track, trigger) => {
    invalidate = trigger;

    return {
      get() {
        track();
        return read();
      },
      set() {
        throw new TypeError(
          'useIterable() returns a read-only ref. Use useWritable() for mutable Streamix state.',
        );
      },
    };
  });

  return {
    ref: ref as IterableRef<T>,
    invalidate,
  };
}

function isDisposed(source: DependencySource<unknown>): boolean {
  return (source as { disposed?: unknown }).disposed === true;
}

function dependencyRef<T>(
  source: DependencySource<T>,
  initialValue: T | undefined,
  owned: boolean,
  sourceName = 'Vue reactive source',
): IterableBridge<T> {
  // Mirrors every emission so reads survive disposal: a completed flow
  // disposes its backing atom, and the last emission must stay readable
  // through the ref instead of throwing inside a render effect.
  let lastValue: T | undefined;
  let lastKnown = false;
  // Delivery contract (React/Angular parity): a failed source read throws
  // into the render effect, where Vue's app.config.errorHandler and
  // onErrorCaptured handle it; pending reads fall back to the initial value;
  // a completed source keeps its last emission. A later successful emission
  // clears the failure in place.
  let failed = false;
  let failure: unknown;
  let storedFailure = false;
  const sourceError = () => (source as { error?: unknown }).error;
  const clearFailure = () => {
    failed = false;
    failure = undefined;
    storedFailure = false;
  };
  const completedValue = (): { found: boolean; value?: T } => {
    if (!('safeValue' in source)) return { found: false };
    if ((source as { readonly hasValue?: unknown }).hasValue === false) return { found: false };
    try {
      return { found: true, value: (source as { readonly safeValue: T }).safeValue };
    } catch {
      return { found: false };
    }
  };
  const withInitialFallback = (value: T | undefined): T =>
    (value === undefined && initialValue !== undefined ? initialValue : value) as T;

  const bridge = readonlyBridgeRef(() => {
    if (failed && storedFailure && sourceError() === undefined) clearFailure();
    if (failed) throw failure;

    if (isDisposed(source)) {
      // A source terminated by failure keeps its error even though disposal
      // cleared the onError handlers before this bridge attached; only a
      // completion without an error serves its retained emission.
      const retainedError = sourceError();
      if (retainedError !== undefined) throw retainedError;
      if (lastKnown) return withInitialFallback(lastValue);
      // Completed before this bridge attached: keep the retained emission.
      const completed = completedValue();
      return completed.found ? withInitialFallback(completed.value) : initialValue as T;
    }

    try {
      // Reading computes a lazy derived; a pending read is state, not failure.
      const value = source.value;
      return value === NO_INITIAL_VALUE ? initialValue as T : withInitialFallback(value);
    } catch (error) {
      const currentError = sourceError();
      // A failed read delivers instead of serving the stale prior value.
      if (currentError !== undefined) throw currentError;
      if ((source as { readonly hasValue?: unknown }).hasValue === false) return initialValue as T;
      throw error;
    }
  });

  const readTraceValue = (): unknown => {
    if (failed) return failure;
    if (isDisposed(source)) return lastValue;
    try {
      const value = source.value;
      return value === NO_INITIAL_VALUE ? lastValue : value;
    } catch {
      return lastValue;
    }
  };

  let subscribing = true;
  recordStreamixDevtoolsEvent({ type: 'subscription', source: sourceName });
  const subscription = source.subscribe(() => {
    try {
      if ((source as { readonly hasValue?: unknown }).hasValue === false) {
        // A derived reverted to an unavailable branch: drop the stale mirror
        // so the getter renders the initial/pending value again.
        lastValue = undefined;
        lastKnown = false;
        clearFailure();
        if (!subscribing) bridge.invalidate();
        return;
      }
      const value = source.value;
      if (value === NO_INITIAL_VALUE) {
        lastValue = undefined;
        lastKnown = false;
        clearFailure();
        if (!subscribing) bridge.invalidate();
        return;
      }
      lastValue = value;
      lastKnown = true;
      // A successful emission clears a stored failure: the view recovers in
      // place on the next render.
      clearFailure();
    } catch {
      // The source disposed between the emission and this read; the mirror
      // keeps the previous emission readable.
    }
    if (!subscribing) {
      bridge.invalidate();
      // The preview is serialized inside the enabled gate: production
      // emissions must not pay a JSON.stringify per write.
      ɵrecordStreamixDevtoolsWrite(sourceName, readTraceValue);
    }
  });
  const errorSubscription = isErrorSource(source)
    ? source.onError((error) => {
      // fail() never notifies value subscribers; failures reach the bridge
      // only through onError.
      failed = true;
      failure = error;
      storedFailure = error !== undefined && sourceError() === error;
      // onError replays an existing failure synchronously. That belongs to the
      // setup read, not to a render invalidation.
      if (!subscribing) bridge.invalidate();
    })
    : undefined;
  subscribing = false;

  const recoverySubscription = errorSubscription
    ? ɵobserveAtomChange(source, () => {
      if (!storedFailure || sourceError() !== undefined) return;
      clearFailure();
      bridge.invalidate();
    })
    : undefined;

  const dispose = ɵcreateDisposer(queue => {
    recordStreamixDevtoolsEvent({ type: 'unsubscribe', source: sourceName });
    queue.run(subscription);
    if (errorSubscription) queue.run(errorSubscription);
    if (recoverySubscription) queue.run(recoverySubscription);
    if (owned && isDisposable(source)) queue.run(() => source.dispose());
  });

  return { ref: bridge.ref, dispose };
}

function asyncIterableRef<T>(
  source: AsyncIterable<T>,
  initialValue: T,
  owned: boolean,
): IterableBridge<T> {
  let value = initialValue;
  let error: unknown;
  let failed = false;
  let active = true;

  const bridge = readonlyBridgeRef(() => {
    if (failed) {
      throw error;
    }

    return value;
  });

  const iterator = source[Symbol.asyncIterator]();

  void (async () => {
    try {
      while (active) {
        const next = await iterator.next();
        if (!active || next.done) {
          break;
        }

        if (next.value === NO_INITIAL_VALUE) continue;
        value = next.value;
        failed = false;
        error = undefined;
        bridge.invalidate();
      }
    } catch (reason) {
      if (!active) {
        return;
      }

      failed = true;
      error = reason;
      bridge.invalidate();
    }
  })();

  const dispose = ɵcreateDisposer(queue => {
    active = false;
    queue.run(() => iterator.return?.());
    if (owned && isDisposable(source)) queue.run(() => source.dispose());
  });

  return { ref: bridge.ref, dispose };
}

/**
 * Reads a Streamix reactive source or any async iterable from Vue.
 *
 * Until the first emission, exposes `initialValue` or `undefined` instead of
 * the internal pending sentinel.
 *
 * If `source.value` is genuinely `undefined`, a supplied `initialValue` is
 * displayed instead; omit it when `undefined` itself is meaningful.
 *
 * Streamix atoms, readables, derived values, and flows use their synchronous
 * `.value` + `subscribe(...)` contract. Vue does not mirror that value into its
 * own state: the returned ref reads directly from the Streamix source and is
 * merely invalidated when the source emits.
 *
 * Plain `AsyncIterable<T>` values have no synchronous current value, so they
 * require an `initialValue`. Their latest emission is exposed through the
 * returned ref and the iterator is closed with the current Vue effect scope.
 *
 * Pass a factory to make this composable own the returned source. Owned
 * disposable Streamix sources are disposed when the current Vue effect scope
 * stops (component unmount, `effectScope().stop()`, etc.). During server
 * rendering the component scope is never stopped, so disposal is also
 * registered with the SSR render context and runs when rendering completes.
 *
 * This composable requires an active Vue effect scope. For manual ownership
 * outside Vue setup, use {@link createIterableBridge} and dispose it directly.
 */
export function useIterable<T>(source: DependencySource<T>, initialValue?: T, sourceName?: string): IterableRef<T>;
export function useIterable<T>(source: AsyncIterable<T>, initialValue: T, sourceName?: string): IterableRef<T>;
export function useIterable<T>(factory: () => DependencySource<T>, initialValue?: T): IterableRef<T>;
export function useIterable<T>(factory: () => AsyncIterable<T>, initialValue: T): IterableRef<T>;
export function useIterable<T>(
  sourceOrFactory:
    | DependencySource<T>
    | AsyncIterable<T>
    | (() => DependencySource<T> | AsyncIterable<T>),
  initialValue?: T,
  sourceName?: string,
): IterableRef<T> {
  requireEffectScope('useIterable()');
  const bridge = createIterableBridgeImpl(sourceOrFactory, initialValue, sourceName);
  registerVueDisposal(bridge.dispose);
  return bridge.ref;
}

/**
 * Bridges one compiler-generated `scope.get(...)` member.
 *
 * Scope members are not always sources: `method(...)` members are callables
 * bound to the scope, and nested scopes are callable objects whose own
 * members hold the sources. Passing either to {@link useIterable} would match
 * its factory overload and invoke the member during setup. This helper
 * classifies the resolved value first: real sources are bridged, everything
 * else is returned untouched.
 *
 * Compiler-facing; author code can call `useIterable(scope.get(name))`
 * explicitly when the member is known to be a source.
 */
export function useScopeMember<T>(member: T, sourceName: string): IterableRef<T> | T {
  if (!isDependencySource<T>(member)) {
    return member;
  }

  return useIterable(member, undefined, sourceName);
}

/**
 * Creates a manually owned bridge for code outside `setup()` or an active
 * Vue effect scope. Call {@link IterableBridge.dispose} when the owner ends.
 */
export function createIterableBridge<T>(source: DependencySource<T>, initialValue?: T): IterableBridge<T>;
export function createIterableBridge<T>(source: AsyncIterable<T>, initialValue: T): IterableBridge<T>;
export function createIterableBridge<T>(factory: () => DependencySource<T>, initialValue?: T): IterableBridge<T>;
export function createIterableBridge<T>(factory: () => AsyncIterable<T>, initialValue: T): IterableBridge<T>;
export function createIterableBridge<T>(
  sourceOrFactory:
    | DependencySource<T>
    | AsyncIterable<T>
    | (() => DependencySource<T> | AsyncIterable<T>),
  initialValue?: T,
): IterableBridge<T> {
  return createIterableBridgeImpl(sourceOrFactory, initialValue);
}

function createIterableBridgeImpl<T>(
  sourceOrFactory:
    | DependencySource<T>
    | AsyncIterable<T>
    | (() => DependencySource<T> | AsyncIterable<T>),
  initialValue?: T,
  sourceName?: string,
): IterableBridge<T> {
  const owned = typeof sourceOrFactory === 'function';
  const source = owned
    ? (sourceOrFactory as () => DependencySource<T> | AsyncIterable<T>)()
    : sourceOrFactory;

  if (isDependencySource<T>(source)) {
    return dependencyRef(source, initialValue, owned, sourceName);
  }

  if (isAsyncIterable<T>(source)) {
    return asyncIterableRef(source, initialValue as T, owned);
  }

  throw new TypeError('useIterable expects a Streamix source or AsyncIterable');
}
