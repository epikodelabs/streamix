import { isRuntimeInstrumentationEnabled } from "../runtime/instrumentation";
import { captureOrigin } from "../runtime/origin";
import { internalRuntime, type ExecutionSpan, type FlowExit } from "../runtime/runtime";
import { DefaultScheduler, finalizeAfterTransaction, getScheduler, isTransactionActive, setScheduler, type Scheduler } from "../runtime/scheduling";
import { createAsyncCoordinator, getIterator, raceNext, type AsyncCoordinator, type RunnerEvent } from "../utils/coordinator";
import { isAtom, NO_INITIAL_VALUE } from "../utils/helpers";
import { iterate } from "./iterate";
import { DONE, isPromiseLike, NEXT, type MaybePromise } from "./operator";
export { NO_INITIAL_VALUE };
export type { Scheduler } from "../runtime/scheduling";

import { ANALOG_DELIVERY, bindProducerCompletion, forwardProducerCompletion, notifyProducerDisposal, waitForIteratorDrain } from "./delivery";
import {
  hasAtomEmitted,
  markAtomAsEmitted,
  registerWithCurrentScope,
} from "./scope";
import { createSubscription, type Subscription } from "./subscription";
import { AtomLifecycle, type AtomLifecycleSession } from "./lifecycle";

/* ─────────────────────────────────────────────────────────────────────────────
 * Architectural Symbols
 * ───────────────────────────────────────────────────────────────────────────*/
const NODE = Symbol("engine.node");
const META = Symbol("engine.meta");
const MARK_DIRTY = Symbol("engine.markDirty");
const FLUSH = Symbol("engine.flush");

/**
 * Thrown when `.value` is read before a source has produced a value.
 *
 * Inside derived formulas the read instead interrupts the formula, so the
 * derived stays pending until its dependencies are ready.
 */
export class PendingAtomError extends Error {
  constructor(message = "Atom has no value yet. Use hasValue, peek(), valueOr(), or subscribe.") {
    super(message);
    this.name = "PendingAtomError";
  }
}

/** Internal control signal: an evaluated dependency has no current value. */
const UNAVAILABLE_DEPENDENCY = Symbol("streamix.unavailableDependency");

/**
 * Runtime options shared by writable atoms, derived atoms, and scope-created
 * atoms.
 */
export interface AtomOptions {
  /**
   * Maximum number of active value subscribers before `subscribe()` rejects a new subscription.
   */
  maxSubscribers?: number;
  /**
   * Handles errors raised by a writable atom or a flow producer.
   */
  onError?: (error: any) => void;
  /**
   * Disposes the atom after an error instead of keeping it recoverable.
   */
  terminateOnError?: boolean;
  /**
   * Controls whether a failed writable atom invalidates dependents after error
   * handlers run, so downstream reads rethrow the error. Applies to writable
   * atoms only; flows record errors and report them through `onError`
   * handlers, and `derived()` always records errors.
   */
  propagateErrors?: boolean;
}

/**
 * Readable reactive value produced by {@link atom}, {@link derived}, and
 * {@link flow}.
 *
 * Readable values expose the current value synchronously through
 * {@link value}, can be subscribed to, and are async iterable for
 * `for await...of` consumers. Only {@link atom} returns a value that is also
 * {@link Writable}.
 */
export interface Readable<T = any> {
  /** Runtime discriminator for atom-like values. */
  readonly type: "atom";
  /** Optional human-readable name used by integrations and diagnostics. */
  readonly name?: string;
  /**
   * Current value. Throws when the atom has errored, is disposed, or has not
   * produced a value yet (see {@link PendingAtomError}).
   */
  readonly value: T;
  /**
   * Non-throwing current value: the last safe value when errored, or
   * `undefined` while pending. Never exposes the internal sentinel.
   */
  readonly safeValue: T | undefined;
  /** Previously emitted value, or `undefined` before the first emission. */
  readonly previous: T | undefined;
  /**
   * True when a value is cached, including an explicit `undefined` or a
   * retained value after failure or disposal. Does not evaluate or track the source.
   */
  readonly hasValue: boolean;
  /** Reads the cache without evaluating or tracking the source. */
  peek(): T | undefined;
  /** Reads `.value`, tracking it in formulas. Returns the fallback if the read throws. */
  valueOr<F>(fallback: F): T | F;
  /** True after the atom has been disposed. */
  readonly disposed: boolean;
  /** True when reactive work is queued but not flushed yet. */
  readonly dirty: boolean;
  /** Last error captured by this atom, if any. */
  readonly error?: any;
  /** Number of active subscribers, when exposed by the implementation. */
  readonly subscriberCount?: number;
  /**
   * Subscribes to this atom's current state and future value changes.
   *
   * If the atom already has a current value, the callback is invoked
   * synchronously once with `(current, previous)` during subscription. Atoms
   * that have not produced a value yet wait for their first emission. The
   * returned subscription must be disposed when the listener is no longer
   * needed.
   */
  subscribe(callback?: (current: T, previous: T) => MaybePromise): Subscription;
  /** Subscribes to atom errors. */
  onError(handler: (error: any) => void): Subscription;
  /** Stops delivery synchronously. Await the result to join resource cleanup. */
  dispose(): MaybePromise<void>;
  /** Iterates values until producer completion, disposal, or iterator closure. */
  [Symbol.asyncIterator](): AsyncIterator<T>;
}

/**
 * Minimal reactive dependency contract accepted by derived formulas.
 *
 * This intentionally supports foreign/read-only atom-like sources that expose
 * synchronous `.value` reads plus a `subscribe(...)` change channel, even if
 * they are not full Streamix atoms.
 */
export interface DependencySource<T = any> {
  readonly value: T;
  subscribe(callback?: (current: T, previous: T) => MaybePromise): Subscription;
}

/**
 * Extracts the value type of an {@link Atom}.
 *
 * Useful when you want to name the type produced by a piped atom without
 * repeating it manually:
 *
 * ```ts
 * const combined = pipe([atom(1), atom('hello')]);
 * type CombinedValue = AtomValue<typeof combined>; // [number, string]
 * ```
 */
export type AtomValue<A> = A extends { value: infer T } ? T : never;

/**
 * Writable atom returned by {@link atom}. Extends {@link Readable}, so a
 * writable atom can be used anywhere a readable value is expected.
 */
export interface Writable<T = any> extends Readable<T> {
  /** Emits a new value. */
  next(value: T): void;
  /** Alias for {@link next}. */
  set(value: T): void;
  /** Puts the atom into an error state and notifies error handlers. */
  fail(err: any, options?: { terminate?: boolean }): void;
  /** Clears a recoverable error state, when supported. */
  recover?(): void;
  /** Clears the stored error without emitting a value, when supported. */
  clearError?(): void;
}

/**
 * A writable atom returned by {@link atom}: readable state plus mutation
 * methods. Equivalent to {@link Writable}.
 */
export type Atom<T = any> = Writable<T>;

/** Internal Node State */
/**
 * Scope object passed to self-based derived formulas.
 *
 * The scope is itself callable: `$(atom)` is shorthand for `$.read(atom)`, and
 * `$(atom1, atom2)` destructures multiple tracked atoms.
 */
export type DerivedScope = {
  <A>(atom: DependencySource<A>): A;
  <T extends DependencySource<any>[]>(...atoms: T): { [K in keyof T]: AtomValue<T[K]> };
  /** Read an atom and register it as a dependency of the current derived computation. */
  read<A>(atom: DependencySource<A>): A;
  /** Register closure or global-scope atoms and return them for destructuring. */
  use<T extends DependencySource<any>[]>(...atoms: T): T extends [infer U] ? U : T;
} & Record<string, unknown>;

interface AtomNode {
  depth: number;
  version: number;
  queued: boolean;
  isResource: boolean;
  conflate: boolean;
  flush: () => void;
  flushing?: boolean;
}

interface AtomRuntimeMeta {
  changeHandlers: Set<() => void>;
  dirtyHandlers: Set<(dirty: boolean) => void>;
  emitHandlers: Set<() => void>;
  disposeHandlers: Set<() => MaybePromise<void>>;
  startOnEmitObserve?: () => void;
  readableView?: Readable<any>;
}

/** Engine Interface */
interface InternalAtomContainer {
  [NODE]: AtomNode;
  [META]: AtomRuntimeMeta;
  [MARK_DIRTY](): void;
  [FLUSH](): void;
  _onDispose?: Set<() => MaybePromise<void>>;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Scheduler
 * ───────────────────────────────────────────────────────────────────────────*/

export { getScheduler, setScheduler, transaction } from "../runtime/scheduling";

/* ─────────────────────────────────────────────────────────────────────────────
 * Dependency Tracking
 * ───────────────────────────────────────────────────────────────────────────*/

interface FormulaContext {
  dependencies: Set<DependencySource<any>>;
  readonly trackSafeValue?: true;
}

const activeFormulaStack: FormulaContext[] = [];

function pushFormulaContext(context?: FormulaContext): FormulaContext {
  const ctx: FormulaContext = context ?? { dependencies: new Set<Readable<any>>() };
  activeFormulaStack.push(ctx);
  return ctx;
}

function popFormulaContext(): void {
  activeFormulaStack.pop();
}

export function getCurrentFormulaContext(): FormulaContext | null {
  return activeFormulaStack.length > 0 ? activeFormulaStack[activeFormulaStack.length - 1] : null;
}

/**
 * Runs the provided function inside a fresh formula context and returns both its
 * result and the set of atoms that were read. Useful for reactive renderers that
 * need to discover dependencies without manually walking every proxy layer.
 */
export function trackDependencies<T>(
  fn: () => T,
  options?: { allowUnavailable?: boolean; captureErrors?: boolean },
): { result: T; dependencies: Set<DependencySource<any>>; error?: unknown } {
  const context = pushFormulaContext();
  try {
    return { result: fn(), dependencies: context.dependencies };
  } catch (error) {
    if (options?.allowUnavailable && error === UNAVAILABLE_DEPENDENCY) {
      return { result: NO_INITIAL_VALUE as T, dependencies: context.dependencies };
    }
    // Scope construction probes callbacks before their derived node exists.
    // Returning the dependencies read before the failure lets the caller
    // subscribe the surviving formula and surface the error as derived state
    // instead of aborting construction.
    if (options?.captureErrors) {
      return { result: NO_INITIAL_VALUE as T, dependencies: context.dependencies, error };
    }
    throw error;
  } finally {
    popFormulaContext();
  }
}


/**
 * Owns a single derived evaluation. Reads made through this owner are recorded
 * as dependencies, and atom proxies created via the owner delegate `.value`
 * reads to `owner.read()`.
 */
class EvaluationOwner {
  private ctx: FormulaContext | null = null;
  private generation = 0;
  private atomViews = new WeakMap<Readable<any>, Readable<any>>();

  /** Read an atom and record it as a dependency of the active evaluation. */
  read<A>(atom: DependencySource<A>): A {
    if (this.ctx) {
      this.ctx.dependencies.add(atom);
    }
    return atom.value;
  }

  /** Register closure or global-scope atoms and return them for destructuring. */
  use<T extends DependencySource<any>[]>(...atoms: T): T extends [infer U] ? U : T {
    atoms.forEach(a => this.read(a));
    // Return single atom if only one, otherwise return array
    return (atoms.length === 1 ? atoms[0] : atoms) as any;
  }

  /** Return a cached atom facade that tracks `.value` reads without a Proxy. */
  wrapAtom<A>(atom: Readable<A>): Readable<A> {
    let view = this.atomViews.get(atom) as Readable<A> | undefined;
    if (!view) {
      view = createTrackedAtomView(this, atom);
      this.atomViews.set(atom, view);
    }
    return view;
  }

  /** Begin a new evaluation generation and return its context. */
  enter(): { context: FormulaContext; generation: number } {
    this.generation++;
    const context: FormulaContext = { dependencies: new Set<Readable<any>>(), trackSafeValue: true };
    this.ctx = context;
    return { context, generation: this.generation };
  }

  /** True if the given context/generation is still the active evaluation. */
  isCurrent(context: FormulaContext, generation: number): boolean {
    return this.ctx === context && this.generation === generation;
  }

  /**
   * End an evaluation and return its collected dependencies, or `null` if a
   * newer evaluation has already superseded it.
   */
  leave(context: FormulaContext, generation: number): Set<DependencySource<any>> | null {
    if (!this.isCurrent(context, generation)) return null;
    this.ctx = null;
    return context.dependencies;
  }
}

/**
 * The callable API surface of a derived scope. Kept as a real class so methods
 * are normal functions and the scope remains debuggable.
 */
class DerivedScopeFacade {
  constructor(private owner: EvaluationOwner) {}

  read<A>(atom: DependencySource<A>): A {
    return this.owner.read(atom);
  }

  use<T extends DependencySource<any>[]>(...atoms: T): T extends [infer U] ? U : T {
    return this.owner.use(...atoms);
  }

  invoke<T extends DependencySource<any>>(first: T, ...rest: DependencySource<any>[]): AtomValue<T> | AtomValue<DependencySource<any>>[] {
    if (rest.length === 0) {
      return this.owner.read(first) as AtomValue<T>;
    }
    return [first, ...rest].map(a => this.owner.read(a)) as AtomValue<DependencySource<any>>[];
  }
}

/**
 * Creates a derived scope proxy over the provided computable instance. Atom
 * properties are lazily wrapped so that `.value` reads register dependencies
 * with the owner. The returned scope is also callable: `$(atom)` reads and
 * tracks the atom.
 */
function createSelf(instance: ComputableInstance, owner: EvaluationOwner): DerivedScope {
  const facade = new DerivedScopeFacade(owner);
  const callable = facade.invoke.bind(facade);

  return new Proxy(callable, {
    get(_target, prop, receiver) {
      if (prop === "read" || prop === "use") {
        const value = Reflect.get(facade, prop, receiver);
        if (typeof value === "function") {
          return value.bind(facade);
        }
        return value;
      }
      const instanceValue = Reflect.get(instance as object, prop, receiver);
      if (isAtom(instanceValue)) {
        return owner.wrapAtom(instanceValue);
      }
      return instanceValue;
    }
  }) as DerivedScope;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Shared Internals
 * ───────────────────────────────────────────────────────────────────────────*/

function createAtomRuntimeMeta(): AtomRuntimeMeta {
  return {
    changeHandlers: new Set(),
    dirtyHandlers: new Set(),
    emitHandlers: new Set(),
    disposeHandlers: new Set(),
  };
}

function getAtomRuntimeMeta(atom: Readable<any>): AtomRuntimeMeta {
  return (atom as unknown as InternalAtomContainer)[META];
}

function tryGetAtomRuntimeMeta(atom: unknown): AtomRuntimeMeta | null {
  if (atom === null || (typeof atom !== "object" && typeof atom !== "function")) {
    return null;
  }

  return (atom as InternalAtomContainer)[META] ?? null;
}

export function asReadable<A>(atom: Readable<A>): Readable<A> {
  const meta = getAtomRuntimeMeta(atom);
  const existing = meta.readableView as Readable<A> | undefined;
  if (existing) return existing;

  const view: Readable<A> = {
    get type() { return atom.type; },
    get name() { return atom.name; },
    get value() { return atom.value; },
    get safeValue() { return atom.safeValue; },
    get previous() { return atom.previous; },
    get hasValue() { return atom.hasValue; },
    peek: () => atom.peek(),
    valueOr: fallback => atom.valueOr(fallback),
    get disposed() { return atom.disposed; },
    get dirty() { return atom.dirty; },
    get error() { return atom.error; },
    get subscriberCount() { return atom.subscriberCount; },
    subscribe: atom.subscribe.bind(atom),
    onError: atom.onError.bind(atom),
    dispose: atom.dispose.bind(atom),
    [Symbol.asyncIterator]: atom[Symbol.asyncIterator].bind(atom),
  };

  forwardProducerCompletion(view, atom);
  meta.readableView = view;
  return view;
}

/**
 * Disposes an atom and waits for its cleanup. Aborting the wait rejects with
 * the signal's reason. The atom stays disposed and cleanup may finish later.
 */
export async function disposeAsync(source: Readable<unknown>, options?: { signal?: AbortSignal }): Promise<void> {
  const cleanup = Promise.resolve(source.dispose());
  const signal = options?.signal;
  if (!signal) return cleanup;
  if (signal.aborted) {
    void cleanup.catch(() => {});
    throw signal.reason;
  }
  return new Promise<void>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    void cleanup.then(
      () => { signal.removeEventListener("abort", cancel); resolve(); },
      error => { signal.removeEventListener("abort", cancel); reject(error); },
    );
  });
}

function throwCleanupErrors(errors: unknown[]): void {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Atom cleanup failed");
}

async function awaitCleanup(tasks: Iterable<MaybePromise<void>>): Promise<void> {
  const results = await Promise.allSettled(tasks);
  throwCleanupErrors(results.flatMap(result => result.status === "rejected" ? [result.reason] : []));
}

function startDisposalHandlers(atom: InternalAtomContainer): Promise<void>[] {
  const handlers = atom[META].disposeHandlers;
  const cleanup = Array.from(handlers, async handler => handler());
  handlers.clear();
  return cleanup;
}

function createTrackedAtomView<A>(owner: EvaluationOwner, atom: Readable<A>): Readable<A> {
  const view = {} as Record<PropertyKey, unknown>;

  for (const key of Object.getOwnPropertyNames(atom)) {
    const descriptor = Object.getOwnPropertyDescriptor(atom, key);
    if (!descriptor) continue;

    if (key === "value") {
      Object.defineProperty(view, key, {
        get: () => owner.read(atom),
        enumerable: descriptor.enumerable ?? true,
        configurable: true,
      });
      continue;
    }

    if (typeof descriptor.value === "function") {
      Object.defineProperty(view, key, {
        value: descriptor.value.bind(atom),
        enumerable: descriptor.enumerable ?? true,
        configurable: true,
        writable: false,
      });
      continue;
    }

    Object.defineProperty(view, key, {
      get: descriptor.get ? () => Reflect.get(atom as object, key, atom) : () => Reflect.get(atom as object, key, atom),
      set: descriptor.set ? (value) => Reflect.set(atom as object, key, value, atom) : undefined,
      enumerable: descriptor.enumerable ?? true,
      configurable: true,
    });
  }

  Object.defineProperty(view, Symbol.asyncIterator, {
    value: atom[Symbol.asyncIterator].bind(atom),
    enumerable: false,
    configurable: true,
  });

  forwardProducerCompletion(view, atom);
  return view as unknown as Readable<A>;
}

function finalizeAtomInstance<T extends Readable<any> & InternalAtomContainer>(instance: T, conflate: boolean): T {
  Object.defineProperty(instance, "_onDispose", {
    get: () => instance[META].disposeHandlers,
    enumerable: false,
  });
  if (conflate) (instance as any)[ANALOG_DELIVERY] = true;
  internalRuntime.register(instance, instance[NODE], captureOrigin());
  // Runtime bookkeeping is not a user lifecycle hook. Keeping it in the
  // public-ish disposal set made an otherwise empty atom appear to retain a
  // disposer, and obscured real iterator cleanup leaks.
  const dispose = instance.dispose.bind(instance);
  instance.dispose = () => {
    try {
      return dispose();
    } finally {
      // Flow cleanup finishes its execution before removing the runtime node.
      // Retain bookkeeping for custom disposers without publishing twice.
      if (internalRuntime.graph.has(instance)) internalRuntime.dispose(instance);
    }
  };
  registerWithCurrentScope(instance as any);
  return instance;
}

export function normalizeError(err: any): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Subscriber Set
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Creates a subscriber set for an atom.
 *
 * Delivery guarantees (pinned by delivery-guarantees.spec.ts):
 *
 * 1. An asynchronous subscriber callback is always awaited before its next
 *    invocation: a busy callback is never re-entered.
 * 2. Delivery is FIFO by default: queued values reach the callback in emission
 *    order, each exactly once.
 * 3. Intermediate updates are never silently discarded by default. Only
 *    explicit analog delivery (conflate = true, the interval/timer analog
 *    opt-in) keeps just the latest pending value per busy subscriber, and it
 *    is marked as such (ANALOG_DELIVERY).
 *
 * @param conflate - If true, values emitted while a subscriber callback is still
 *   running are coalesced: only the latest pending value is delivered once the
 *   callback finishes. This is used by latest-value sequence delivery. If false, every emitted value
 *   is still delivered sequentially (callbacks are never re-entered), and no
 *   intermediate values are dropped.
 */
function createSubscriberSet<T>(errorHandlers: Set<(error: any) => void>, conflate: boolean) {
  type Delivery = { current: T; previous: T };

  type Subscriber = {
    callback: (current: T, previous: T) => MaybePromise;
    busy: boolean;
    pending: Delivery[];
  };

  const subs = new Set<Subscriber>();
  /**
   * A write from inside a synchronous subscriber callback re-enters
   * `broadcast()`. Queueing at the broadcast level keeps every subscriber on
   * the same emission order; per-subscriber `busy`/`pending` alone lets the
   * nested write reach later subscribers before the outer emission does.
   */
  const pendingBroadcasts: { delivery: Delivery; recipients: Subscriber[] }[] = [];
  let broadcasting = false;

  // Producers that need coordinated admission (discrete flows) wait until
  // every subscriber has drained this emission. Subscribers that are idle and
  // have no queued deliveries keep the wait free in the common synchronous
  // case.
  const idleWaiters: Array<() => void> = [];

  const reportCallbackError = (reason: unknown): void => {
    const error = normalizeError(reason);
    for (const handler of [...errorHandlers]) try { handler(error); } catch {}
  };

  const isIdle = (): boolean => {
    for (const sub of subs) {
      if (sub.busy || sub.pending.length > 0) return false;
    }
    return true;
  };

  const settleIdle = (): void => {
    if (idleWaiters.length === 0 || !isIdle()) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  };

  const finish = (sub: Subscriber): void => {
    if (!subs.has(sub)) {
      settleIdle();
      return;
    }
    sub.busy = false;
    const queued = sub.pending.shift();
    if (queued !== undefined) invoke(sub, queued);
    else settleIdle();
  };

  const invoke = (sub: Subscriber, initial: Delivery): void => {
    sub.busy = true;
    let queued: Delivery | undefined = initial;

    while (queued !== undefined) {
      if (!subs.has(sub)) {
        sub.busy = false;
        sub.pending.length = 0;
        settleIdle();
        return;
      }

      const { current, previous } = queued;
      queued = undefined;

      try {
        const result = sub.callback(current, previous);
        if (isPromiseLike(result)) {
          // Async callback: delivery resumes from finish() once the promise
          // settles, so values emitted meanwhile queue up in `pending`.
          Promise.resolve(result).then(
            () => finish(sub),
            err => {
              reportCallbackError(err);
              finish(sub);
            }
          );
          return;
        }
      } catch (err) {
        reportCallbackError(err);
      }

      // Drain synchronously emitted follow-up values iteratively so feedback
      // loops (a subscriber writing the same atom) cannot grow the stack.
      queued = sub.pending.shift();
    }

    sub.busy = false;
    settleIdle();
  };

  const deliver = (sub: Subscriber, delivery: Delivery): void => {
    if (!subs.has(sub)) return;
    if (sub.busy) {
      if (conflate) sub.pending.length = 0;
      sub.pending.push(delivery);
    } else {
      invoke(sub, delivery);
    }
  };

  return {
    get size() { return subs.size; },
    add(callback: Subscriber["callback"]) {
      const subscriber: Subscriber = { callback, busy: false, pending: [] };
      subs.add(subscriber);
      return subscriber;
    },
    emit(sub: Subscriber, current: T, previous: T) {
      deliver(sub, { current, previous });
    },
    delete(sub: Subscriber) {
      subs.delete(sub);
      sub.pending.length = 0;
      settleIdle();
    },
    clear() {
      subs.clear();
      settleIdle();
    },
    /**
     * Returns a completion promise when some subscriber is still busy (or has
     * queued deliveries). Discrete flows await it before pulling the next
     * value, so a slow subscriber paces the producer and every other
     * subscriber. Writable and derived atoms ignore the promise because their
     * producers are synchronous.
     */
    broadcast(current: T, previous: T): Promise<void> | undefined {
      if (subs.size === 0) return undefined;
      // A subscriber added after this write gets the latest value via replay.
      const emission = { delivery: { current, previous }, recipients: [...subs] };
      if (broadcasting) {
        // A synchronous subscriber wrote during delivery. Replaying the
        // nested emission after the current one finishes preserves FIFO for
        // every subscriber, including ones not yet visited by the outer loop.
        if (conflate) pendingBroadcasts.length = 0;
        pendingBroadcasts.push(emission);
        return undefined;
      }

      broadcasting = true;
      try {
        let next: (typeof pendingBroadcasts)[number] | undefined = emission;
        while (next !== undefined) {
          for (const sub of next.recipients) deliver(sub, next.delivery);
          next = pendingBroadcasts.shift();
        }
      } finally {
        broadcasting = false;
      }

      if (isIdle()) return undefined;
      return new Promise<void>(resolve => idleWaiters.push(resolve));
    }
  };
}

function notifyChangeHandlers(atom: Readable<any>): void {
  internalRuntime.changed(atom);
  const handlers = getAtomRuntimeMeta(atom).changeHandlers;
  if (handlers.size === 0) return;
  for (const h of Array.from(handlers)) {
    try { h(); } catch { /* suppress dependent errors */ }
  }
}

export function onAtomDirtyChange(atom: Readable<any>, handler: (dirty: boolean) => void): () => void {
  const handlers = getAtomRuntimeMeta(atom).dirtyHandlers;
  handlers.add(handler);
  internalRuntime.demandChanged();
  return () => {
    handlers.delete(handler);
    internalRuntime.demandChanged();
  };
}

function notifyDirtyHandlers(atom: Readable<any>, dirty: boolean): void {
  const handlers = getAtomRuntimeMeta(atom).dirtyHandlers;
  if (handlers.size === 0) return;
  for (const h of Array.from(handlers)) {
    try { h(dirty); } catch { /* suppress dirty observers */ }
  }
}

export function onAtomEmit(atom: Readable<any>, handler: () => void): () => void {
  const meta = getAtomRuntimeMeta(atom);
  meta.startOnEmitObserve?.();
  const handlers = meta.emitHandlers;
  handlers.add(handler);
  internalRuntime.demandChanged();
  return () => {
    handlers.delete(handler);
    internalRuntime.demandChanged();
  };
}

function emitAtomValue(atom: Readable<any>): void {
  markAtomAsEmitted(atom);
  const handlers = getAtomRuntimeMeta(atom).emitHandlers;
  if (handlers.size === 0) return;
  for (const h of Array.from(handlers)) {
    try { h(); } catch { /* suppress emit observers */ }
  }
}

function clearAtomObservers(atom: InternalAtomContainer): void {
  const meta = atom[META];
  if (meta.changeHandlers.size || meta.dirtyHandlers.size || meta.emitHandlers.size) {
    internalRuntime.demandChanged();
  }
  meta.changeHandlers.clear();
  meta.dirtyHandlers.clear();
  meta.emitHandlers.clear();
}

/** Observes Streamix state transitions, including recovery without a value emission. @internal */
export function ɵobserveAtomChange(dep: DependencySource<unknown>, handler: () => void): Subscription | undefined {
  const meta = tryGetAtomRuntimeMeta(dep);
  if (!meta) return undefined;
  meta.changeHandlers.add(handler);
  internalRuntime.demandChanged();
  return createSubscription(() => {
    meta.changeHandlers.delete(handler);
    internalRuntime.demandChanged();
  });
}

function observeDependencyChange(dep: DependencySource<any>, handler: () => void): Subscription {
  const subscription = ɵobserveAtomChange(dep, handler);
  if (subscription) return subscription;

  if (typeof dep.subscribe === "function") {
    let subscribing = true;
    const unsubscribe = dep.subscribe((current, previous) => {
      // Stateful foreign sources can synchronously replay their current value.
      if (!subscribing || !Object.is(current, previous)) handler();
    });
    subscribing = false;
    return createSubscription(() => {
      try {
        return unsubscribe();
      } catch {
        return undefined;
      }
    });
  }

  return createSubscription(() => {});
}

interface AtomBaseConfig<T> {
  /** Diagnostics-only: read stored state without evaluating or tracking dependencies. */
  getCachedValue: () => T;
  /** Flow subscriptions include handles without a value callback. */
  getSubscriberCount?: () => number;
  conflate: boolean;
  maxSubscribers: number;
  node: AtomNode;
  getDisposed: () => boolean;
  getDirty: () => boolean;
  getError: () => any;
  getValue: (instance: Readable<T> & InternalAtomContainer) => T;
  getSafeValue?: (instance: Readable<T> & InternalAtomContainer) => T;
  getPrevious: (instance: Readable<T> & InternalAtomContainer) => T;
  markDirty: (instance: Readable<T> & InternalAtomContainer) => void;
  beforeSubscribe?: (instance: Readable<T> & InternalAtomContainer) => void;
  onSubscribed?: (
    callback: ((current: T, previous: T) => MaybePromise) | undefined,
    unsubscribe: Subscription,
    instance: Readable<T> & InternalAtomContainer,
  ) => void;
  onUnsubscribe?: (
    callback: ((current: T, previous: T) => MaybePromise) | undefined,
    unsubscribe: Subscription,
    instance: Readable<T> & InternalAtomContainer,
  ) => MaybePromise<void>;
  onDispose: (instance: Readable<T> & InternalAtomContainer) => MaybePromise<void>;
}

function createAtomBase<T>(config: AtomBaseConfig<T>) {
  const meta = createAtomRuntimeMeta();
  const errorHandlers = new Set<(error: any) => void>();
  const subs = createSubscriberSet<T>(errorHandlers, config.conflate);
  let disposal: Promise<void> | undefined;

  const instance: Readable<T> & InternalAtomContainer = {
    type: "atom",
    [META]: meta,

    get disposed() { return config.getDisposed(); },
    get dirty() { return config.getDirty(); },
    get error() { return config.getError(); },
    get subscriberCount() { return config.getSubscriberCount?.() ?? subs.size; },

    get value() {
      const ctx = getCurrentFormulaContext();
      let value: T;
      try {
        value = config.getValue(instance);
      } catch (error) {
        // Record recoverable failed dependencies without registering a read
        // rejected by the circular evaluation or disposal guards.
        if (ctx && !config.getDisposed() && config.getError() === error) ctx.dependencies.add(instance);
        throw error;
      }
      ctx?.dependencies.add(instance);
      if (value === NO_INITIAL_VALUE) {
        // Inside a formula this read is an interruption, not an error: the
        // derived stays pending until the dependency emits.
        if (ctx) throw UNAVAILABLE_DEPENDENCY;
        throw new PendingAtomError();
      }
      return value;
    },

    get safeValue() {
      // Operator setup also probes dependencies. Its internal snapshot reads
      // must stay untracked, while an authored derived formula can follow them.
      const context = getCurrentFormulaContext();
      if (context?.trackSafeValue) context.dependencies.add(instance);
      let safe: T;
      if (config.getSafeValue) {
        safe = config.getSafeValue(instance);
      } else {
        try {
          safe = instance.value;
        } catch {
          safe = config.getPrevious(instance);
        }
      }
      // Pending state is exposed through hasValue/peek, never as the sentinel.
      return (safe as unknown) === NO_INITIAL_VALUE ? undefined : safe;
    },

    get hasValue() {
      // Readiness is a cached-state probe: it must not evaluate a lazy derived
      // or swallow the error that construction-time evaluation would surface.
      return config.getCachedValue() !== NO_INITIAL_VALUE;
    },

    peek() {
      const cached = config.getCachedValue();
      return cached === NO_INITIAL_VALUE ? undefined : cached;
    },

    valueOr<F>(fallback: F): T | F {
      try {
        return instance.value;
      } catch {
        return fallback;
      }
    },

    get previous() {
      const prior = config.getPrevious(instance);
      // Before the first emission there is no previous value.
      return (prior as unknown) === NO_INITIAL_VALUE ? undefined : prior;
    },

    [NODE]: config.node,
    [MARK_DIRTY]() { config.markDirty(instance); },
    [FLUSH]() { config.node.flush(); },

    subscribe(callback) {
      config.beforeSubscribe?.(instance);
      if (config.getDisposed()) return createSubscription(() => {});
      if (subs.size >= config.maxSubscribers) {
        throw new Error(`Maximum subscriber limit (${config.maxSubscribers}) reached`);
      }
      const subscriber = callback ? subs.add(callback) : undefined;
      // A derived with a value subscriber is demanded by definition; other
      // derived reads may now need to resume.
      if (subscriber) internalRuntime.demandChanged();

      const unsubscribe = createSubscription(async () => {
        if (subscriber) {
          subs.delete(subscriber);
          internalRuntime.demandChanged();
        }
        await config.onUnsubscribe?.(callback, unsubscribe, instance);
      });
      config.onSubscribed?.(callback, unsubscribe, instance);

      // Atom subscriptions are stateful: once an atom has produced a value,
      // every new subscriber observes that current value immediately. Use the
      // subscriber queue rather than invoking the callback directly so async
      // callbacks keep the same serialization/conflation guarantees as normal
      // emissions.
      if (subscriber && !config.getDisposed() && hasAtomEmitted(instance) && instance.hasValue) {
        subs.emit(subscriber, instance.safeValue as T, config.getPrevious(instance) as T);
      }

      return unsubscribe;
    },

    onError(handler: (error: any) => void): Subscription {
      if (config.getDisposed()) return createSubscription(() => {});
      errorHandlers.add(handler);
      const error = config.getError();
      if (error !== undefined) try { handler(error); } catch {}
      return createSubscription(() => { errorHandlers.delete(handler); });
    },

    [Symbol.asyncIterator]() { return iterate(this); },
    dispose() {
      if (disposal) return disposal;
      let resolve!: (value: MaybePromise<void>) => void;
      let reject!: (error: unknown) => void;
      disposal = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
      // Existing fire-and-forget disposal remains safe. Awaiting callers can
      // observe cleanup failures through this same promise.
      void disposal.catch(() => {});
      try { resolve(config.onDispose(instance)); }
      catch (error) { reject(error); }
      finally { notifyProducerDisposal(instance); }
      return disposal;
    },
  };

  // Diagnostics-only reader: allocating it costs memory on every atom, so
  // production builds (instrumentation off) create no closure here.
  if (isRuntimeInstrumentationEnabled()) {
    internalRuntime.diagnostics.registerAtomState(instance, () => {
      const value = config.getCachedValue();
      return { hasValue: value !== NO_INITIAL_VALUE, value: value === NO_INITIAL_VALUE ? undefined : value,
        subscribers: config.getSubscriberCount?.() ?? subs.size, error: config.getError() };
    });
  }
  return {
    instance: finalizeAtomInstance(instance, config.conflate),
    meta,
    errorHandlers,
    subs,
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * fromIterator() - Atom runtime over an async iterable
 * ───────────────────────────────────────────────────────────────────────────*/

export interface FromIteratorOptions<T> extends AtomOptions {
  /** Value exposed before the source async iterable emits for the first time. */
  initialValue?: T;
}

/**
 * Creates a readable atom backed by an async iterable.
 *
 * The source starts when the first subscriber attaches and is closed when the
 * atom is disposed. Completion releases the producer and retains the final value.
 * Values yielded by the iterable become atom emissions.
 */
function fromIteratorInternal<T>(
  acquire: (
    reportError: (error: unknown) => void,
    retainCleanupError: (error: unknown) => void,
  ) => AsyncIterator<T>,
  options: FromIteratorOptions<T> | undefined,
  conflate: boolean,
): Readable<T> {
  const maxSubscribers = options?.maxSubscribers ?? 1000;

  const hasInitialValue = options != null
    && Object.prototype.hasOwnProperty.call(options, "initialValue");
  let current: T = hasInitialValue ? options!.initialValue as T : NO_INITIAL_VALUE as T;
  let previous: T = current;
  let disposed = false;
  let lifecycle!: AtomLifecycle;
  let errorValue: Error | undefined;
  let hasNewValue = false;
  let dirty = false;

  let instance!: Readable<T> & InternalAtomContainer & { fail(err: any, options?: { terminate?: boolean }): void };
  const subscriptions = new Set<Subscription>();
  let iterator: AsyncIterator<T> | undefined;
  let acquiringIterator: Promise<void> | undefined;
  let closingIterator: Promise<void> | undefined;
  const cleanupErrors: unknown[] = [];
  const supersededCleanupErrors: unknown[] = [];
  let awaitingNext = false;
  let execution: ExecutionSpan | undefined;
  let executionExit: FlowExit = "cancel";

  const setDirty = (next: boolean) => {
    if (dirty === next) return;
    dirty = next;
    notifyDirtyHandlers(instance, next);
  };

  const broadcast = (val: T) => subs.broadcast(val, previous);

  const broadcastLatest = () => {
    if (!hasNewValue) return;
    hasNewValue = false;
    broadcast(current);
  };

  const stopIterator = async (captureFailure: boolean) => {
    if (acquiringIterator) await acquiringIterator;
    if (closingIterator) return closingIterator;
    // Detach before awaiting return() so reentrant shutdown cannot close it twice.
    const closing = iterator;
    iterator = undefined;
    if (closing && typeof (closing as any).return === "function") {
      const completion = Promise.withResolvers<void>();
      closingIterator = completion.promise;
      try { await closing.return!(); }
      catch (error) { if (captureFailure) cleanupErrors.push(error); }
      finally {
        closingIterator = undefined;
        completion.resolve();
      }
    }
  };

  const disposeInstance = async (released: Promise<void>): Promise<void> => {
    if (disposed) return;
    disposed = true;
    internalRuntime.dispose(instance);
    setDirty(false);
    node.version++;
    subs.clear();
    errorHandlers.clear();
    notifyProducerDisposal(instance);
    getScheduler().remove(node);

    await released;

    for (const handler of instance[META].disposeHandlers) {
      try { await handler(); }
      catch (error) { cleanupErrors.push(error); }
    }
    instance[META].disposeHandlers.clear();

    for (const sub of subscriptions) {
      try { await sub(); }
      catch (error) { cleanupErrors.push(error); }
    }
    subscriptions.clear();

    clearAtomObservers(instance);
  };

  const run = async (session: AtomLifecycleSession) => {
    executionExit = "cancel";
    const span = internalRuntime.beginExecution(instance, instance.name, internalRuntime.diagnostics.originOf(instance));
    execution = span;
    try {
      const acquisition = Promise.withResolvers<void>();
      acquiringIterator = acquisition.promise;
      try {
        iterator = acquire(error => {
          if (lifecycle.canEmit(session)) {
            lifecycle.noteRecoverableFailure();
            execution?.error(error);
            instance.fail(error, { terminate: false });
          }
        }, error => supersededCleanupErrors.push(error));
      } finally {
        acquiringIterator = undefined;
        acquisition.resolve();
      }
      while (lifecycle.canEmit(session)) {
        const drain = waitForIteratorDrain(instance);
        if (drain) {
          await drain;
          continue;
        }
        awaitingNext = true;
        const requestedAt = span.reports ? performance.now() : undefined;
        let result: IteratorResult<T>;
        try { result = await iterator.next(); }
        finally { awaitingNext = false; }
        if (!lifecycle.canEmit(session) || result.done) break;

        span.next(result.value, requestedAt);
        previous = current;
        current = result.value;
        hasNewValue = true;
        errorValue = undefined;
        lifecycle.noteHealthyEmission();
        emitAtomValue(instance);
        notifyChangeHandlers(instance);

        let delivered: Promise<void> | undefined;
        if (conflate) {
          if (subs.size > 0) instance[MARK_DIRTY]();
        } else {
          delivered = broadcast(current);
        }
        // Settle downstream derived nodes synchronously with the emission.
        getScheduler().flush();
        // Coordinated admission: a discrete flow pulls its next value only
        // after every direct subscriber has drained this emission, so one
        // slow subscriber paces the producer and the other subscribers.
        // Analog flows keep coalescing and do not wait.
        if (delivered) await delivered;
      }
      if (lifecycle.canEmit(session)) {
        executionExit = "complete";
        // Deliver the final analog value before consumers finish iteration.
        if (conflate) broadcastLatest();
        const cleanupStart = cleanupErrors.length;
        await stopIterator(true);
        if (!lifecycle.canEmit(session)) return;
        if (cleanupErrors.length > cleanupStart) {
          executionExit = "error";
          instance.fail(cleanupErrors[cleanupStart], { terminate: options?.terminateOnError });
          return;
        }
        await lifecycle.complete();
      }
    } catch (err) {
      executionExit = "error";
      if (lifecycle.canEmit(session)) {
        instance.fail(err, { terminate: options?.terminateOnError });
      }
    } finally {
      if (execution === span) {
        span.finish(executionExit, executionExit === "error" ? errorValue : undefined);
        execution = undefined;
      }
      await lifecycle.complete(executionExit === "error" ? "error" : "complete");
    }

  };

  const node: AtomNode = {
    depth: 0, version: 0, queued: false, flushing: false,
    isResource: true, conflate,
    flush() {
      if (disposed || (!dirty && !hasNewValue) || node.flushing) return;
      node.flushing = true;
      try {
        setDirty(false);
        broadcastLatest();
      } finally {
        node.flushing = false;
      }
    },
  };

  const base = createAtomBase<T>({
    getCachedValue: () => current,
    getSubscriberCount: () => lifecycle?.subscriberCount ?? 0,
    conflate,
    maxSubscribers,
    node,
    getDisposed: () => disposed,
    getDirty: () => dirty,
    getError: () => errorValue,
    getValue: () => {
      // A stored failure survives idle disposal: report the cause instead of
      // masking it with "Atom has been disposed".
      if (errorValue !== undefined) throw errorValue;
      if (disposed) throw new Error("Atom has been disposed");
      return current;
    },
    getSafeValue: () => current,
    getPrevious: () => previous,
    markDirty: () => {
      if (disposed || dirty) return;
      setDirty(true);
      getScheduler().queueFlush(node);
    },
    onSubscribed: (_callback, unsubscribe) => {
      subscriptions.add(unsubscribe);
      lifecycle.addSubscriber();
    },
    onUnsubscribe: async (_callback, unsubscribe) => {
      if (!subscriptions.delete(unsubscribe)) return;
      const releasesProducer = lifecycle.subscriberCount === 1 && !lifecycle.disposed;
      await lifecycle.removeSubscriber();
      if (releasesProducer) throwCleanupErrors([...cleanupErrors, ...supersededCleanupErrors]);
    },
    onDispose: async () => {
      await lifecycle.dispose();
      throwCleanupErrors([...cleanupErrors, ...supersededCleanupErrors]);
    },
  });

  const { instance: baseInstance, errorHandlers, subs } = base;
  instance = baseInstance as typeof instance;
  lifecycle = new AtomLifecycle({
    start: session => { void run(session).catch(() => {}); },
    release: async (_session, reason) => {
      if (execution !== undefined) {
        execution.finish(executionExit, executionExit === "error" ? errorValue : undefined);
        execution = undefined;
      }
      await stopIterator(reason === "dispose" || reason === "idle");
    },
    dispose: released => disposeInstance(released),
  });
  bindProducerCompletion(instance, lifecycle);
  // Flow identity is tracked unconditionally so `changed()` can dedupe graph
  // 'change' events against flow 'next' events in every configuration. The
  // read-only state reader closure is skipped in production builds, where
  // nothing observes it.
  internalRuntime.markFlowNode(instance);
  if (isRuntimeInstrumentationEnabled()) {
    internalRuntime.registerFlow(instance, () => ({
      started: lifecycle.started, awaitingNext, subscribers: lifecycle.subscriberCount,
      hasValue: current !== NO_INITIAL_VALUE, value: current === NO_INITIAL_VALUE ? undefined : current,
    }));
  }
  if (hasInitialValue) {
    emitAtomValue(instance);
  }
  instance[META].startOnEmitObserve = () => lifecycle.activate();
  if (instance[META].emitHandlers.size > 0) {
    instance[META].startOnEmitObserve();
  }

  Object.assign(instance, {
    fail(err: any, errorOptions?: { terminate?: boolean }) {
      if (disposed) return;
      const previousError = errorValue;
      errorValue = normalizeError(err);
      for (const h of errorHandlers) try { h(errorValue); } catch {}
      if (options?.onError) try { options.onError(errorValue); } catch {}

      if (errorOptions?.terminate ?? false) {
        void lifecycle.dispose("error");
      } else if (errorValue !== undefined && errorValue !== previousError && !disposed) {
        notifyChangeHandlers(instance);
        getScheduler().flush();
      }
    }
  });

  return instance;
}

/**
 * Creates a readable atom backed by an async iterable. Atom state itself has no
 * analog/discrete delivery mode; every source value is observable.
 */
export function fromIterator<T>(
  source: AsyncIterable<T>,
  options?: FromIteratorOptions<T>,
): Readable<T> {
  return fromIteratorInternal(() => source[Symbol.asyncIterator](), options, false);
}

function watchDependencies(
  deps: Iterable<DependencySource<any>>,
  callback: () => void,
): () => void {
  const subscriptions = new Map<DependencySource<any>, Subscription>();
  for (const dep of deps) {
    subscriptions.set(dep, observeDependencyChange(dep, callback));
  }
  function cleanup() {
    for (const unsubscribe of subscriptions.values()) {
      unsubscribe();
    }
    subscriptions.clear();
  }
  return cleanup;
}

function createLatestAsyncCoordinator<T>() {
  let generation = 0;
  let coordinator: AsyncCoordinator<T> | undefined;
  let closed = false;
  const sourceGeneration = new Map<number, number>();
  const restartWaiters = new Set<(restarted: boolean) => void>();

  const wakeRestartWaiters = (restarted: boolean): void => {
    const waiting = [...restartWaiters];
    restartWaiters.clear();
    for (const resolve of waiting) resolve(restarted);
  };

  return {
    get epoch(): number { return generation; },

    addLatestSource(source: AsyncIterator<T>): number {
      if (closed) {
        try { void source.return?.(); } catch { /* source already closing */ }
        return generation;
      }
      generation++;
      if (!coordinator) {
        coordinator = createAsyncCoordinator<T>([source], { syncDrain: true });
        sourceGeneration.set(0, generation);
      } else {
        const index = coordinator.addSource(source);
        sourceGeneration.set(index, generation);
      }
      wakeRestartWaiters(true);
      return generation;
    },

    /** Waits for a replacement source after a recoverable failure. */
    waitForRestart(epoch: number): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      if (generation !== epoch) return Promise.resolve(true);
      return new Promise<boolean>(resolve => restartWaiters.add(resolve));
    },

    async next() {
      if (!coordinator) return DONE;

      while (true) {
        const result = await coordinator.next();
        if (result.done) return DONE;
        if (sourceGeneration.get(result.value.sourceIndex) !== generation) {
          continue;
        }
        return result;
      }
    },

    async return() {
      closed = true;
      sourceGeneration.clear();
      wakeRestartWaiters(false);
      await coordinator?.return?.();
      coordinator = undefined;
    }
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * flow() - Async Resource Node
 * ───────────────────────────────────────────────────────────────────────────*/

export interface FlowOptions extends AtomOptions {
  /** Sequence delivery mode. `discrete` preserves every emission; `analog` keeps the latest pending value. */
  mode?: "discrete" | "analog";
}

export function flow<T>(
  source: AsyncIterable<T> | Iterable<T> | ((signal: AbortSignal) => AsyncIterable<T> | Iterable<T>),
  options?: FlowOptions
): Readable<T> {
  const { mode = "discrete", ...atomOptions } = options ?? {};
  let initialValue: T | undefined;
  let hasInitialValue = false;

  if (isAtom(source)) {
    try {
      initialValue = (source as any).safeValue;
      hasInitialValue = hasAtomEmitted(source);
    } catch {}
  }

  const acquire = (
    reportError: (error: unknown) => void,
    retainCleanupError: (error: unknown) => void,
  ): AsyncIterator<T> => {
    let controller: AbortController | undefined;
    const latest = createLatestAsyncCoordinator<T>();
    let stopped = false;
    const cleanupErrors: unknown[] = [];

    const makeSource = (): AsyncIterator<T> => {
      const localController = new AbortController();
      controller = localController;
      const signal = localController.signal;

      let cleanupDeps: (() => void) | undefined;

      async function* run() {
        const context = pushFormulaContext();
        let produced: AsyncIterable<T> | Iterable<T>;
        let setupFailure: { error: unknown } | undefined;

        try {
          produced = typeof source === "function"
            ? source(signal)
            : source;

          // A direct Atom source may already have seeded this Flow's current
          // value. In that case its subscription replay is state, not a new
          // sequence emission, so suppress only that synchronous replay. If
          // the source changed before the Flow actually starts, keep the
          // replay so the Flow catches up to the newer current value.
          if (hasInitialValue && isAtom(source) && produced === source) {
            try {
              const sourceCurrent = source.safeValue;
              if (hasAtomEmitted(source) && Object.is(sourceCurrent, initialValue)) {
                produced = iterate(source, { replayCurrent: false });
              }
            } catch {}
          }
        } catch (error) {
          // An uninitialized dependency read is a pending state, not a
          // failure. Other synchronous setup failures still surface, but
          // only after their dependencies are observed so a recovery can
          // restart the producer.
          setupFailure = { error };
        } finally {
          popFormulaContext();
        }

        if (signal.aborted) return;
        const error = setupFailure?.error;
        if (setupFailure && error !== UNAVAILABLE_DEPENDENCY &&
            (!context.dependencies.size || options?.terminateOnError)) throw error;

        let changedDuringSetup = false;
        const restart = () => {
          if (stopped || signal.aborted) return;
          if (!cleanupDeps) {
            changedDuringSetup = true;
            return;
          }

          localController.abort();
          latest.addLatestSource(makeSource());
        };
        cleanupDeps = watchDependencies(context.dependencies, restart);
        if (signal.aborted) {
          cleanupDeps();
          return;
        }
        signal.addEventListener("abort", cleanupDeps, { once: true });
        if (changedDuringSetup) {
          // Let the coordinator finish registering this run before adding its replacement.
          queueMicrotask(restart);
          return;
        }

        if (setupFailure) {
          if (error !== UNAVAILABLE_DEPENDENCY) reportError(error);
          // Suspend this source until a tracked dependency changes (which
          // aborts and replaces it) or the consumer stops.
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              resolve();
              return;
            }
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          return;
        }

        let iterator: AsyncIterator<T> | Iterator<T> | undefined;
        let completed = false;

        try {
          iterator = getIterator(produced!);
          while (!signal.aborted) {
            const result = await raceNext(iterator, signal);
            if (signal.aborted) break;
            if (result.done) {
              completed = true;
              break;
            }
            yield result.value;
          }
        } finally {
          // A recoverable runtime failure keeps its dependency watchers so a
          // dependency update can replace this source. Completion, explicit
          // cancellation, and terminating failures release them as before.
          if (completed || signal.aborted || stopped || options?.terminateOnError) {
            cleanupDeps?.();
          }
          try { await iterator?.return?.(); }
          catch (error) {
            if (controller !== localController) retainCleanupError(error);
            else if (stopped) cleanupErrors.push(error);
            else if (completed && !signal.aborted) throw error;
          }
        }
      }

      return run()[Symbol.asyncIterator]();
    };

    latest.addLatestSource(makeSource());

    const iterator: AsyncIterator<T> = {
      async next() {
        while (!stopped) {
          const epoch = latest.epoch;
          let event: IteratorResult<RunnerEvent<T>>;
          try {
            event = await latest.next() as IteratorResult<RunnerEvent<T>>;
          } catch (error) {
            if (options?.terminateOnError) throw error;
            reportError(error);
            if (!(await latest.waitForRestart(epoch))) return DONE;
            continue;
          }
          if (event.done) return DONE;

          const item = event.value;

          if (item.type === "value") {
            return NEXT(item.value);
          }

          if (item.type === "error") {
            if (options?.terminateOnError) throw item.error;
            // Recoverable failure: publish the error state and keep this
            // producer alive for a dependency-triggered replacement.
            reportError(item.error);
            if (!(await latest.waitForRestart(epoch))) return DONE;
            continue;
          }

          if (item.type === "complete") {
            return DONE;
          }
        }

        return DONE;
      },

      async return() {
        stopped = true;
        controller?.abort();
        await latest.return();
        throwCleanupErrors(cleanupErrors);
        return DONE;
      }
    };

    return iterator;
  };

  return fromIteratorInternal(
    acquire,
    hasInitialValue ? { ...atomOptions, initialValue } : atomOptions,
    mode === "analog",
  );
}

/* ─────────────────────────────────────────────────────────────────────────────
 * atom() - Mutable State Node
 * ───────────────────────────────────────────────────────────────────────────*/

/**
 * Creates a writable atom without an initial value.
 *
 * The value type should usually be provided explicitly:
 *
 * ```ts
 * const user = atom<User>();
 * ```
 */
export function atom<T = any>(): Atom<T>;
/**
 * Creates a writable atom that intentionally starts without an initial value.
 */
export function atom<T = any>(noInitialValue: typeof NO_INITIAL_VALUE, options?: AtomOptions): Atom<T>;
/**
 * Creates a writable atom with an initial value.
 *
 * ```ts
 * const count = atom(0);
 * count.set(count.value + 1);
 * ```
 */
export function atom<T = any>(initialValue: T, options?: AtomOptions): Atom<T>;
export function atom<T = any>(
  initialValue?: T | typeof NO_INITIAL_VALUE,
  options?: AtomOptions
): Atom<T> {
  const resolvedOptions = options;

  const maxSubscribers = resolvedOptions?.maxSubscribers ?? 1000;
  const terminateOnError = resolvedOptions?.terminateOnError ?? false;
  const propagateErrors = resolvedOptions?.propagateErrors ?? true;

  const hasInitialValue = arguments.length > 0 && initialValue !== NO_INITIAL_VALUE;
  let current = hasInitialValue ? initialValue as T : NO_INITIAL_VALUE as T;
  let previous = current;
  let disposed = false;
  let lastNotified = current;
  let errorValue: Error | undefined;
  let dirty = false;
  let transactionTouched = false;

  let instance!: Writable<T> & InternalAtomContainer;
  const subscriptions = new Set<Subscription>();

  const broadcast = () => subs.broadcast(current, previous);

  const setDirty = (next: boolean): void => {
    if (dirty === next) return;
    dirty = next;
    notifyDirtyHandlers(instance, next);
  };

  const flushInternal = () => {
    if (disposed) return;
    if (Object.is(lastNotified, current)) return;
    
    lastNotified = current;
    node.version++;
    broadcast();
  };

  const node: AtomNode = {
    depth: 0, version: 0, queued: false, flushing: false,
    isResource: false, conflate: false,
    flush() {
      if (disposed || node.flushing) return;
      
      node.flushing = true;
      try {
        // Clear before broadcasting so a write from a subscriber can queue a
        // subsequent transactional flush.
        setDirty(false);
        flushInternal();
      } finally {
        node.flushing = false;
      }
    },
  };

  const base = createAtomBase<T>({
    getCachedValue: () => current,
    conflate: false,
    maxSubscribers,
    node,
    getDisposed: () => disposed,
    getDirty: () => dirty,
    getError: () => errorValue,
    getValue: () => {
      if (disposed) throw new Error("Atom has been disposed");
      if (errorValue !== undefined) throw errorValue;
      return current;
    },
    getSafeValue: () => current,
    getPrevious: () => previous,
    markDirty: () => {
      if (disposed || node.queued) return;
      if (isTransactionActive()) setDirty(true);
      getScheduler().queueFlush(node);
    },
    onSubscribed: (_callback, unsubscribe) => {
      subscriptions.add(unsubscribe);
    },
    onUnsubscribe: (_callback, unsubscribe) => {
      subscriptions.delete(unsubscribe);
    },
    onDispose: () => {
      if (disposed) return;
      disposed = true;
      internalRuntime.dispose(instance);
      setDirty(false);
      getScheduler().remove(node);
      notifyProducerDisposal(instance);
      const cleanup = startDisposalHandlers(instance);
      for (const s of subscriptions) s();
      subscriptions.clear();
      subs.clear();
      errorHandlers.clear();
      clearAtomObservers(instance);
      return awaitCleanup(cleanup);
    },
  });

  const { instance: baseInstance, errorHandlers, subs } = base;
  instance = baseInstance as Writable<T> & InternalAtomContainer;

  Object.assign(instance, {
    next(value: T) {
      if (disposed) return;
      errorValue = undefined;

      if (isTransactionActive()) {
        if (!transactionTouched) {
          previous = current;
          transactionTouched = true;
          finalizeAfterTransaction(() => { transactionTouched = false; });
        }
      } else if (!transactionTouched) {
        previous = current;
      }
      current = value;
      emitAtomValue(instance);

      // Dependents are notified immediately. During a transaction they queue
      // their recomputation; otherwise derived state updates synchronously.
      notifyChangeHandlers(instance);

      if (isTransactionActive()) {
        if (subs.size > 0) instance[MARK_DIRTY]();
      } else {
        lastNotified = current;
        node.version++;
        broadcast();
        // Settle invalidated derived nodes synchronously in dependency-depth
        // order so subscribers observe the write before next() returns, and
        // diamond graphs publish only their final value. Transactions flush
        // at commit instead (the scheduler self-guards mid-transaction).
        getScheduler().flush();
      }
    },
    set(value: T) { this.next(value); },
    fail(err: any, errorOptions?: { terminate?: boolean }) {
      if (disposed) return;
      const previousError = errorValue;
      errorValue = normalizeError(err);

      const shouldTerminate = errorOptions?.terminate ?? terminateOnError;
      for (const h of errorHandlers) try { h(errorValue); } catch {}
      if (resolvedOptions?.onError) try { resolvedOptions.onError(errorValue); } catch {}

      if (shouldTerminate) {
        // Route through the shared disposal path so async cleanup handlers are
        // awaited and their failures reported by a later dispose() call.
        void instance.dispose();
      } else {
        if (propagateErrors) instance[MARK_DIRTY]();
        if (errorValue !== undefined && errorValue !== previousError && !disposed) {
          notifyChangeHandlers(instance);
          getScheduler().flush();
        }
      }
    },
    recover() {
      if (disposed || errorValue === undefined) return;
      errorValue = undefined;
      notifyChangeHandlers(instance);
      instance[MARK_DIRTY]();
      getScheduler().flush();
    },
    clearError() { this.recover?.(); },
  });
  if (hasInitialValue) {
    emitAtomValue(instance);
  }
  return instance;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Computable helpers - manufactured class around callback
 * ───────────────────────────────────────────────────────────────────────────*/

interface ComputableInstance {
  compute(self?: DerivedScope): unknown;
  onInit?(self?: DerivedScope): void;
  onDispose?(): void;
}

function isGeneratorFunction(fn: (...args: any[]) => any): boolean {
  return fn.constructor?.name === "GeneratorFunction";
}

function bindComputableMembers(target: Record<string, unknown>, fn: (...args: any[]) => any): void {
  const excluded = new Set([
    "length",
    "name",
    "prototype",
    "arguments",
    "caller",
    "compute",
    "onConstruct",
    "onInit",
    "onDispose",
  ]);

  for (const source of [fn, fn.prototype]) {
    if (!source) continue;
    for (const name of Object.getOwnPropertyNames(source)) {
      if (name === "constructor" || excluded.has(name) || name in target) continue;
      const value = (source as any)[name];
      target[name] = typeof value === "function" ? value.bind(target) : value;
    }
  }
}

function runGenerator(gen: Generator<unknown, unknown, unknown>, self: DerivedScope): unknown {
  const step = (value?: unknown): unknown => {
    const result = value === undefined ? gen.next() : gen.next(value);

    if (result.done) return result.value;

    const yielded = result.value;

    if (isPromiseLike(yielded)) {
      void Promise.resolve(yielded).catch(() => {});
      gen.return(undefined);
      throw new Error("derived() formulas must return synchronously. Use flow() for async work.");
    }

    if (isAtom(yielded)) {
      return step(self.read(yielded));
    }

    return step(yielded);
  };

  return step();
}

function createFunctionComputable(fn: (...args: any[]) => any): ComputableInstance {
  const state = Object.create(fn.prototype ?? Object.prototype) as ComputableInstance & Record<string, unknown>;
  const bound = fn.bind(state);

  bindComputableMembers(state, fn);

  const onConstruct = (fn as any).onConstruct;
  const onInit = (fn as any).onInit;
  const onDispose = (fn as any).onDispose;

  if (typeof onConstruct === "function") {
    onConstruct.call(state);
  }

  state.compute = (self?: DerivedScope) => {
    const result = bound(self);
    return isGeneratorFunction(fn)
      ? runGenerator(result as Generator<unknown, unknown, unknown>, self as DerivedScope)
      : result;
  };

  state.onInit = (self?: DerivedScope) => {
    if (typeof onInit === "function") {
      onInit.call(state, self);
    }
  };

  state.onDispose = () => {
    if (typeof onDispose === "function") {
      onDispose.call(state);
    }
  };

  return state;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * derived() - Computed Node
 * ───────────────────────────────────────────────────────────────────────────*/

export type SyncOnly<T> = T extends PromiseLike<unknown> | Generator ? never : Awaited<T>;

/**
 * Creates a readonly atom computed from other atoms.
 *
 * Dependencies are tracked when the callback reads atoms through `self.read`,
 * `self.use`, or the callable shorthand `self(atom)`.
 *
 * `derived()` is intentionally synchronous. If the computation needs `await`,
 * cancellation, or restart semantics, model it as a `flow()` instead.
 */
export function derived<T>(fn: (self: DerivedScope) => SyncOnly<T>, options?: AtomOptions): Readable<T>;
/**
 * Creates a readonly atom from a generator-based computation.
 *
 * The generator may yield atoms before returning the computed value synchronously.
 */
export function derived<T>(fn: (self: DerivedScope) => Generator<Readable<any>, SyncOnly<T>, any>, options?: AtomOptions): Readable<T>;
export function derived<T>(...args: any[]): Readable<T> {
  let computableFactory: () => ComputableInstance;
  let options: AtomOptions | undefined;

  const first = args[0];
  const second = args[1];

  // Handle the supported overloads:
  // 1. derived((self) => T, options?)
  if (typeof first === "function") {
    // Check if it's a class with compute method (for ComputableInstance)
    if (first.prototype && typeof first.prototype.compute === "function") {
      const Class = first as new () => ComputableInstance;
      computableFactory = () => new Class();
    } else {
      // Regular function
      computableFactory = () => createFunctionComputable(first);
    }
    options = second as AtomOptions | undefined;
  } else {
    throw new Error("derived() requires a function as the first argument");
  }

  const computable = computableFactory();
  const owner = new EvaluationOwner();
  const self = createSelf(computable, owner);

  if (typeof computable.onInit === "function") {
    computable.onInit(self);
  }

  const maxSubscribers = options?.maxSubscribers ?? 1000;
  const terminateOnError = options?.terminateOnError ?? false;

  let current = NO_INITIAL_VALUE as T;
  let previous = NO_INITIAL_VALUE as T;
  let disposed = false;
  let initialized = false;
  let running = false;
  let errorValue: Error | undefined;
  let notifyPending = false;
  let dirty = false;
  let transactionTouched = false;
  // Value last delivered to (or published for) subscribers. Mid-transaction
  // reads may advance `current`; comparing against this keeps the commit
  // notification to one per transaction and skips a net-zero epoch.
  let lastNotified = current;

  let instance!: Readable<T> & InternalAtomContainer;
  const dependencies = new Set<DependencySource<any>>();
  const depSubscriptions = new Map<DependencySource<any>, Subscription>();
  let stopGraphInvalidation: (() => void) | undefined;
  let stopDemandReader: (() => void) | undefined;
  // Subscriptions without a value callback still observe errors and state;
  // demand must count them even though they allocate no subscriber record.
  let subscriptionHandles = 0;

  const setDirty = (next: boolean) => {
    if (dirty === next) return;
    dirty = next;
    notifyDirtyHandlers(instance, next);
  };

  const broadcast = () => subs.broadcast(current, previous);

  const commitValue = (next: T) => {
    if (Object.is(current, next)) return;

    if (isTransactionActive()) {
      if (!transactionTouched) {
        previous = current;
        transactionTouched = true;
        finalizeAfterTransaction(() => { transactionTouched = false; });
      }
    } else if (!transactionTouched && !notifyPending) {
      previous = current;
    }
    current = next;
    node.version++;
    if (next !== NO_INITIAL_VALUE) {
      emitAtomValue(instance);
    }

    notifyChangeHandlers(instance);

    if (isTransactionActive() || transactionTouched || node.flushing) {
      // Hold the notification until the transaction (or the scheduler flush
      // that is recomputing this node) publishes it exactly once.
      notifyPending = true;
    } else {
      lastNotified = current;
      if (subs.size > 0) {
        // A revert to NO_INITIAL_VALUE (an unavailable dependency branch) must
        // notify subscribers too, so framework adapters can render pending
        // instead of freezing the last value. Object.is() above guarantees this
        // is a real transition, not a repeated sentinel commit.
        broadcast();
      }
    }
  };

  const processDependencies = (context: FormulaContext) => {
    const next = context.dependencies;
    // Validate graph replacement before releasing the previous dependencies.
    internalRuntime.dependencies(instance, next);
    for (const [dep, subscription] of depSubscriptions) {
      if (!next.has(dep)) {
        subscription();
        depSubscriptions.delete(dep);
      }
    }
    dependencies.clear();
    for (const dep of next) dependencies.add(dep);

    let maxDepth = -1;
    for (const dep of dependencies) {
      const depNode = (dep as Partial<InternalAtomContainer> as any)[NODE] as AtomNode | undefined;
      if (depNode !== undefined && depNode.depth > maxDepth) maxDepth = depNode.depth;
      if (internalRuntime.isKnown(dep)) continue;
      if (depSubscriptions.has(dep)) continue;

      const handler = () => {
        if (disposed) return;
        if (!isTransactionActive() && !node.flushing && !running) {
          try {
            recompute();
          } catch (err) {
            reportError(err);
          }
        } else {
          instance[MARK_DIRTY]();
        }
      };
      depSubscriptions.set(dep, observeDependencyChange(dep, handler));
    }
    node.depth = maxDepth + 1;
  };
  // Graph-managed invalidation for Streamix-owned dependencies. Foreign
  // DependencySource instances continue using observeDependencyChange().
  const invalidate = () => {
    if (disposed) return;
    // Graph notifications invalidate; they must not evaluate immediately.
    // Eager evaluation here can publish intermediate diamond results before
    // sibling dependencies have received the same source update. The runtime
    // scheduler processes dirty derived nodes in dependency-depth order.
    // Explicit .value reads can still compute synchronously on demand.
    instance[MARK_DIRTY]();
  };

  const compute = (): { result: T; context: FormulaContext; generation: number } => {
    if (running) throw new Error("Circular dependency detected in derived()");

    running = true;
    const { context, generation } = owner.enter();
    pushFormulaContext(context);

    try {
      const result = computable.compute(self);
      if (isPromiseLike(result)) {
        throw new Error("derived() formulas must return synchronously. Use flow() for async work.");
      }
      initialized = true;
      processDependencies(context);
      return { result: result as T, context, generation };
    } catch (err) {
      // An unavailable read is a valid, non-error derived state. The read was
      // tracked before interruption, so its first emission can wake us up.
      processDependencies(context);
      if (err === UNAVAILABLE_DEPENDENCY) {
        initialized = true;
        return { result: NO_INITIAL_VALUE as T, context, generation };
      }
      throw err;
    } finally {
      popFormulaContext();
      running = false;
      owner.leave(context, generation);
    }
  };

  const recompute = () => {
    const { result: next } = compute();
    setDirty(false);

    const recovered = errorValue !== undefined;
    errorValue = undefined;

    if (recovered && Object.is(current, next)) notifyChangeHandlers(instance);
    commitValue(next);
  };

  const reportError = (reason: unknown) => {
    const previousError = errorValue;
    const error = normalizeError(reason);
    errorValue = error;
    setDirty(false);
    notifyPending = false;
    if (error !== previousError && !terminateOnError) notifyChangeHandlers(instance);
    // Deliver failures through the error channel without rebroadcasting the last value.
    for (const handler of errorHandlers) try { handler(error); } catch {}
    if (terminateOnError) instance.dispose();
    return error;
  };

  const flushInternal = () => {
    if ((!dirty && !notifyPending) || disposed || node.flushing) return;
    // Dormant subgraphs keep their edges and dirty marker but skip eager
    // evaluation. A later .value read or subscriber recomputes on demand.
    if (!internalRuntime.hasDemand(instance)) {
      notifyPending = false;
      internalRuntime.invalidateDownstream(instance);
      return;
    }
    node.flushing = true;
    try {
      if (dirty) recompute();
      if (notifyPending) {
        if (!Object.is(lastNotified, current)) {
          lastNotified = current;
          if (subs.size > 0) broadcast();
        }
        notifyPending = false;
      }
    } catch (err) {
      reportError(err);
    } finally {
      node.flushing = false;
    }
  };

  const node: AtomNode = {
    depth: 0, version: 0, queued: false, flushing: false,
    isResource: false, conflate: false,
    flush: flushInternal,
  };

  const base = createAtomBase<T>({
    getCachedValue: () => current,
    conflate: false,
    maxSubscribers,
    node,
    getDisposed: () => disposed,
    getDirty: () => dirty,
    getError: () => errorValue,
    getValue: () => {
      if (disposed) throw new Error("Atom has been disposed");
      if (running) throw new Error("Circular dependency detected in derived()");

      if (!initialized) {
        try {
          const { result } = compute();
          current = result;
          previous = current;
          // The first computed value is the published baseline: subscribers
          // replay it, and a later transaction that returns to it must not
          // notify against the creation sentinel.
          lastNotified = current;
          if (result !== NO_INITIAL_VALUE) {
            emitAtomValue(instance);
          }
        } catch (err) {
          initialized = true;
          const error = reportError(err);
          if (terminateOnError) throw error;
        }
      } else if (dirty) {
        try {
          recompute();
          // The pending subscriber notification is already queued by
          // commitValue(). Marking the node dirty again would recompute it a
          // second time when the transaction commits.
          if (notifyPending && subs.size > 0) getScheduler().queueFlush(node);
        } catch (err) {
          const error = reportError(err);
          if (terminateOnError) throw error;
        }
      }

      if (errorValue !== undefined) throw errorValue;
      return current;
    },
    getSafeValue: () => {
      try {
        return instance.value;
      } catch {
        return current;
      }
    },
    getPrevious: () => {
      try { instance.value; } catch {}
      return previous;
    },
    markDirty: () => {
      if (disposed || dirty) return;
      setDirty(true);
      getScheduler().queueFlush(node);
    },
    beforeSubscribe: () => {
      try { instance.value; } catch {}
    },
    onSubscribed: () => {
      subscriptionHandles++;
      internalRuntime.demandChanged();
    },
    onUnsubscribe: () => {
      subscriptionHandles = Math.max(0, subscriptionHandles - 1);
      internalRuntime.demandChanged();
    },
    onDispose: () => {
      if (disposed) return;
      disposed = true;
      internalRuntime.dispose(instance);
      stopGraphInvalidation?.();
      stopDemandReader?.();
      setDirty(false);
      getScheduler().remove(node);
      notifyPending = false;

      for (const sub of depSubscriptions.values()) sub();
      depSubscriptions.clear();
      dependencies.clear();
      subs.clear();
      errorHandlers.clear();
      notifyProducerDisposal(instance);
      const cleanup = startDisposalHandlers(instance);
      clearAtomObservers(instance);

      if (typeof computable.onDispose === "function") cleanup.push((async () => computable.onDispose!())());
      return awaitCleanup(cleanup);
    },
  });

  const { instance: baseInstance, errorHandlers, subs } = base;
  instance = baseInstance;
  // Register only after createAtomBase has produced the real derived node.
  // Registering earlier silently stores the invalidator under `undefined`.
  stopGraphInvalidation = internalRuntime.onInvalidate(instance, invalidate);
  stopDemandReader = internalRuntime.registerDemandReader(instance, () => {
    if (subscriptionHandles > 0) return true;
    // Internal observers (scope loading/dirty tracking, framework recovery
    // bridges, foreign dependency subscriptions) consume state changes even
    // when they are not value subscribers.
    const meta = instance[META];
    return meta.dirtyHandlers.size > 0
      || meta.emitHandlers.size > 0
      || meta.changeHandlers.size > 0;
  });

  return instance;
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Test Harness
 * ───────────────────────────────────────────────────────────────────────────*/

export function createTestScheduler(): Scheduler { return new DefaultScheduler(); }

export function createTestEnvironment() {
  const scheduler = createTestScheduler();
  const originalScheduler = getScheduler();

  return {
    scheduler,
    run<T>(fn: () => T): T {
      setScheduler(scheduler);
      try { return fn(); } finally { setScheduler(originalScheduler); }
    },
    flush() { scheduler.flush(); },
    reset() { setScheduler(originalScheduler); }
  };
}
