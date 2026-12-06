import {
  atom,
  isPromiseLike,
  type Readable,
  type MaybePromise,
} from '../atoms';
import { normalizeError } from '../atoms/atom';
import { DONE } from '../atoms/operator';
import { createSubscription } from '../atoms/subscription';
import { ANALOG_DELIVERY, bindProducerCompletion } from '../atoms/delivery';
import { DeliveryBudget, type DeliveryBudgetOptions } from '../atoms/delivery-budget';
import { pushChannel, type PushChannel, type CyclicBufferOverflow } from './push-channel';
import type { StreamixSource, SyncPoll } from '../utils/source-protocol';
import { internalRuntime, type ExecutionSpan } from '../runtime/runtime';
import { finalizeAfterTransaction, isTransactionActive } from '../runtime/scheduling';

/** The write-only producer interface for adapting callback-driven APIs. */
export interface PushSink<T> {
  /**
   * Delivers a value. Await this for cooperative backpressure in discrete
   * mode.
   *
   * Resolves when the value is accepted into the bounded buffer, or when the
   * overflow policy drops it — it does not wait for delivery, the atom's
   * current value update, or subscriber callbacks. In discrete mode, awaiting
   * applies backpressure only while the buffer is full. In analog mode the
   * value is admitted immediately, replacing the newest pending value when
   * the buffer is full, so `push()` never blocks.
   */
  push(value: T): Promise<void>;
  /** Terminates the source with an error; queued values are discarded. */
  fail(reason: unknown): void;
  /**
   * Stops accepting new values. Producers already blocked inside `push()`
   * are admitted and delivered before the source completes; pushes made after
   * this call resolve but are ignored.
   */
  complete(): void;
}

export type PushOverflow = Exclude<CyclicBufferOverflow, 'replace-latest'>;

export interface PushChannelSourceOptions {
  /** Optional diagnostic name. */
  name?: string;
  /**
   * Discrete preserves each accepted event. Analog retains the pending prefix
   * and replaces only the newest pending value when the buffer is full; with
   * the default capacity of 1, every push replaces the pending value.
   */
  mode?: 'discrete' | 'analog';
  /**
   * Maximum accepted events awaiting delivery. With prefetching (the default)
   * the per-iterator delivery queue is bounded by the same capacity, so both
   * stages can hold up to this many values. With `prefetch: false` only the
   * admission buffer exists. In analog mode it bounds the retained prefix
   * plus the coalesced newest value.
   */
  capacity?: number;
  /** Discrete overflow handling; defaults to `block`. Ignoring returned promises defeats backpressure. */
  overflow?: PushOverflow;
  /**
   * Iterator delivery strategy; defaults to `true`.
   *
   * With prefetching, the pump moves accepted values into a per-iterator
   * queue (also bounded by `capacity`) so pulls return immediately. A lagging
   * iterator can therefore hold up to `capacity` accepted values in addition
   * to the admission buffer, and producer backpressure reflects admission
   * only. Set this to `false` to have the iterator pull directly from the
   * bounded admission queue: no delivery backlog is populated, a pull waits
   * for admission, and `push()` backpressure reflects the consumer's pull
   * rate. Callback subscribers are notified as values are pulled in this
   * mode; without an active iterator they still receive values from the pump.
   */
  prefetch?: boolean;
  /** Propagate errors from resource teardown rather than suppressing them. */
  reportCleanupErrors?: boolean;
}

export type PushChannelConnect<T> = (sink: PushSink<T>, signal: AbortSignal) => MaybePromise<void | (() => MaybePromise<void>)>;

type ListenerDelivery<T> = { value: T; previous: T };

type Listener<T> = {
  callback?: (current: T, previous: T) => MaybePromise;
  replay?: Promise<void>;
  /** Per-consumer budget; set only when the subscriber opts in. */
  budget?: DeliveryBudget<ListenerDelivery<T>>;
  draining?: boolean;
};

type Session<T> = {
  controller: AbortController;
  stopped: boolean;
  finishing: boolean;
  pumping: boolean;
  pumpScheduled: boolean;
  settled: boolean;
  queued: PushChannel<T>;
  cleanup?: () => MaybePromise<void>;
  ready?: Promise<void>;
  cleanupPromise?: Promise<void>;
  execution?: ExecutionSpan;
};

/**
 * Adapts an externally pushed event source to a shared Streamix Readable.
 *
 * Connection is lazy and shared among callback subscribers and one active async
 * iterator. The source disconnects when the last consumer leaves. Reconnecting
 * creates a new session; late events from an old session are ignored.
 *
 * Subscribers receive the latest current value immediately when available.
 * The async iterator receives new events (not a replay of the current snapshot).
 *
 * `push()` resolves when the value is accepted into the bounded buffer, or
 * when the overflow policy drops it. It does not wait for delivery, the
 * current value update, or callback subscribers; those happen asynchronously
 * in the pump. In discrete mode, awaiting `push()` applies backpressure only
 * while the buffer is full. External APIs that ignore `push()` promises
 * cannot be flow-controlled; select a dropping/error overflow policy for
 * those APIs if memory must remain bounded.
 *
 * In `analog` mode the source-side buffer keeps its pending prefix and
 * replaces the newest pending value when full, so a consumer that falls
 * behind sees the oldest queued values followed by the newest one. `capacity`
 * bounds how many prefix values are retained and defaults to 1, where every
 * push replaces the pending value and `push()` never blocks.
 *
 * `complete()` stops accepting new values but still admits producers that are
 * already blocked inside `push()`; the source completes after those values and
 * the buffered prefix have been delivered. Pushes made after `complete()`
 * resolve without being delivered.
 *
 * By default the pump prefetches accepted values into a per-iterator queue.
 * Pass `prefetch: false` when the iterator itself should pull from the bounded
 * admission buffer, so producer backpressure reflects the pull rate and no
 * second backlog exists.
 *
 * ## Cooperative pacing
 *
 * A timer-backed producer must await admission before scheduling its next
 * emission:
 *
 * ```ts
 * __streamixConnectChannel<number>(sink => {
 *   let timer: ReturnType<typeof setTimeout>;
 *   const tick = async () => {
 *     await sink.push(readSensor());
 *     timer = setTimeout(tick, 16);
 *   };
 *   timer = setTimeout(tick, 16);
 *   return () => clearTimeout(timer);
 * });
 * ```
 *
 * Calling `sink.push()` from `setInterval` as fire-and-forget does not apply
 * backpressure: with `overflow: 'block'`, the ignored promises accumulate in
 * the session's blocked queue without bound. Awaiting `push()` is the only
 * blocking-backpressure boundary.
 *
 * This implementation intentionally supports one active async iterator, matching
 * the existing Streamix shared-source contract. Callback subscribers multicast.
 */
/** @internal Shared connection lifecycle for built-in factories and the DOM entry point. */
export function __streamixConnectChannel<T>(connect: PushChannelConnect<T>, options: PushChannelSourceOptions = {}): Readable<T> {
  const reportCleanupErrors = options.reportCleanupErrors ?? false;
  const mode = options.mode ?? 'discrete';
  const analog = mode === 'analog';
  const capacity = options.capacity ?? (analog ? 1 : 16);
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError('pushChannel capacity must be a positive safe integer');
  }
  const overflow = options.overflow ?? (analog ? 'drop-oldest' : 'block');
  if (analog && (overflow === 'block' || overflow === 'error')) {
    throw new TypeError('pushChannel analog mode requires a dropping overflow policy');
  }
  if (options.prefetch !== undefined && typeof options.prefetch !== 'boolean') {
    throw new TypeError('pushChannel prefetch must be a boolean');
  }
  const prefetch = options.prefetch ?? true;

  const state = atom<T>();
  // Capture the writable surface before hiding it from the returned source.
  const emitState = state.next.bind(state);
  const failState = state.fail.bind(state);
  const baseDispose = state.dispose.bind(state);
  const listeners = new Set<Listener<T>>();
  let consumer: { channel: PushChannel<T>; closed: boolean } | null = null;
  let currentSession: Session<T> | null = null;
  let cleanupBarrier: Promise<void> | undefined;
  let closed = false;
  let completed = false;
  let lastDelivery: { value: T; previous: T } | undefined;
  let failed: Error | undefined;
  let disposal: Promise<void> | undefined;
  let terminalCleanup: Promise<void> | undefined;
  let terminalSession: Session<T> | undefined;
  let terminalPending = false;
  const completionListeners = new Set<() => void>();

  const runCleanup = async (cleanup?: () => MaybePromise<void>) => {
    if (!cleanup) return;
    try { await cleanup(); }
    catch (error) { if (reportCleanupErrors) throw error; }
  };

  const finishIterator = (error?: Error) => {
    const it = consumer;
    if (!it || it.closed) return;
    if (error) it.channel.fail(error);
    else it.channel.complete();
  };

  const finishExecution = (session: Session<T>, outcome: 'complete' | 'cancel' | 'error', error?: Error) => {
    const execution = session.execution;
    session.execution = undefined;
    execution?.finish(outcome, error);
  };

  const stopSession = (session: Session<T>): Promise<void> => {
    if (session.cleanupPromise) return session.cleanupPromise;
    let finish!: (cleanup: Promise<void>) => void;
    const cleanupPromise = new Promise<void>(resolve => { finish = resolve; });
    session.cleanupPromise = cleanupPromise;
    cleanupBarrier = cleanupPromise;
    const releaseBarrier = () => {
      if (cleanupBarrier === cleanupPromise) cleanupBarrier = undefined;
    };
    void cleanupPromise.then(releaseBarrier, releaseBarrier);
    session.stopped = true;
    if (currentSession === session) currentSession = null;
    if (!completed || closed) finishExecution(session, 'cancel');
    session.controller.abort();

    // Resolve pending producer pushes. Old session callbacks cannot cross into
    // the next session, even if their originating transport emits late.
    void session.queued.return();

    if (session.settled) {
      // Setup already returned its cleanup synchronously (the common case for
      // DOM/timer sources). Tear down in the same turn so `unsubscribe()` and
      // `dispose()` have the same synchronous cleanup semantics as other atoms.
      const fn = session.cleanup;
      session.cleanup = undefined;
      finish(runCleanup(fn));
    } else {
      const ready = session.ready ?? Promise.resolve();
      // `ready` is responsible for running cleanup if setup settles after stop.
      finish(ready.then(async () => {
        const fn = session.cleanup;
        session.cleanup = undefined;
        await runCleanup(fn);
      }));
    }
    return cleanupPromise;
  };

  const finishComplete = (session: Session<T>) => {
    if (session.stopped || session.queued.length || session.pumping) return;
    completed = true;
    terminalPending = reportCleanupErrors;
    terminalSession = session;
    terminalCleanup = stopSession(session);
    const complete = () => {
      terminalPending = false;
      terminalSession = undefined;
      if (closed) return;
      finishExecution(session, 'complete');
      finishIterator();
      for (const listener of completionListeners) {
        try { listener(); } catch { /* Completion observers cannot interrupt delivery. */ }
      }
      completionListeners.clear();
    };
    if (!terminalPending) complete();
    else void terminalCleanup.then(complete, error => {
      terminalPending = false;
      terminalSession = undefined;
      if (closed) return;
      failed = normalizeError(error);
      finishExecution(session, 'error', failed);
      completionListeners.clear();
      failState(failed, { terminate: false });
      finishIterator(failed);
    });
  };

  const fail = (session: Session<T>, reason: unknown) => {
    if (session.stopped || closed || completed) return;
    failed = normalizeError(reason);
    completed = true;
    finishExecution(session, 'error', failed);
    completionListeners.clear();
    failState(failed, { terminate: false });
    finishIterator(failed);
    terminalCleanup = stopSession(session);
  };

  const reportListenerError = (reason: unknown): void => {
    if (closed || completed) return;
    // Consumer failures belong on the source's error channel: they must be
    // observable, but they do not terminate the shared producer.
    failState(normalizeError(reason), { terminate: false });
  };

  /**
   * Serializes callback delivery for a budgeted listener. Budgeted listeners
   * are decoupled from the pump so a slow consumer only delays itself: its
   * queue is bounded by its own policy.
   */
  const drainListener = (listener: Listener<T>): void => {
    if (listener.draining || !listener.budget) return;
    listener.draining = true;
    void (async () => {
      try {
        while (listeners.has(listener) && listener.callback) {
          const delivery = listener.budget!.dequeue();
          if (delivery === undefined) break;
          try {
            await listener.callback(delivery.value, delivery.previous);
          } catch (error) {
            reportListenerError(error);
          }
        }
      } finally {
        listener.draining = false;
        // A delivery may have arrived while the drain was unwinding.
        if (listener.budget!.pending > 0) drainListener(listener);
      }
    })();
  };

  const deliverToListeners = (value: T, previous: T): Promise<unknown>[] => {
    const deliveryListeners = [...listeners];
    const pending: Promise<unknown>[] = [];
    for (const listener of deliveryListeners) {
      if (!listener.callback || !listeners.has(listener)) continue;
      if (listener.budget) {
        try {
          if (listener.budget.enqueue({ value, previous })) drainListener(listener);
        } catch (error) {
          reportListenerError(error);
        }
        continue;
      }
      // Replays and event delivery are serialized per listener. A subscriber
      // joining during delivery gets this value through replay only.
      const callback = listener.callback;
      const invoke = () => listeners.has(listener) ? callback(value, previous) : undefined;
      if (listener.replay) {
        const chained = listener.replay.then(invoke)
          .catch(error => { reportListenerError(error); });
        listener.replay = Promise.resolve(chained).then(() => {});
        pending.push(chained);
      } else {
        try {
          const result = invoke();
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            pending.push(Promise.resolve(result).catch(error => { reportListenerError(error); }));
          }
        } catch (error) {
          reportListenerError(error);
        }
      }
    }
    return pending;
  };

  /** Publishes a dequeued value to the atom and callback subscribers. */
  const deliver = (session: Session<T>, value: T): Promise<unknown>[] => {
    const previous = lastDelivery ? lastDelivery.value : value;
    lastDelivery = { value, previous };
    emitState(value);
    session.execution?.next(value);
    // A synchronous poll can run the pump inside transaction(). Defer raw
    // listener dispatch until commit so subscribers never observe a
    // mid-transaction value while the reactive graph is still batched.
    if (isTransactionActive()) {
      finalizeAfterTransaction(() => { void deliverToListeners(value, previous); });
      return [];
    }
    return deliverToListeners(value, previous);
  };

  const pump = async (
    session: Session<T>,
    takeNow?: (result: IteratorYieldResult<T>) => void,
  ) => {
    if (session.pumping || session.stopped) return;
    session.pumping = true;
    try {
      while (!session.stopped && session.queued.length) {
        const it = consumer;
        // Yield to the consumer when its queue is full. A synchronous poll
        // can take over immediately after draining that queue.
        if (it && !it.closed && !takeNow) {
          if (!prefetch && !it.channel.hasPendingPull()) break;
          if (prefetch && !analog && it.channel.length >= capacity) break;
        }
        const polled = session.queued.pollSync();
        if (polled.status !== 'available' || polled.result.done) break;
        const item = polled.result;
        if (takeNow) {
          takeNow(item);
          takeNow = undefined;
        } else if (it && !it.closed) {
          void it.channel.push(item.value);
        }

        const pending = deliver(session, item.value);
        if (pending.length) await Promise.all(pending);
      }
    } catch (error) {
      fail(session, error);
    } finally {
      session.pumping = false;
      if (session.finishing) finishComplete(session);
    }
  };

  const schedulePump = (session: Session<T>) => {
    if (session.pumpScheduled || session.pumping) return;
    session.pumpScheduled = true;
    // Deliver on a microtask, like the shared-source ring buffer did: a
    // synchronous burst coalesces (analog keeps the latest), and an initial
    // emission can still be cancelled by an immediate unsubscribe.
    queueMicrotask(() => {
      session.pumpScheduled = false;
      void pump(session);
    });
  };

  const next = (session: Session<T>, value: T): Promise<void> => {
    if (closed || completed || session.stopped || session.finishing) return Promise.resolve();
    try {
      const admitted = session.queued.push(value);
      schedulePump(session);
      return Promise.resolve(admitted);
    } catch {
      fail(session, new Error('pushChannel buffer capacity exceeded'));
    }
    return Promise.resolve();
  };

  const startSession = () => {
    if (closed || completed || currentSession || (!listeners.size && !consumer)) return;
    const session: Session<T> = {
      controller: new AbortController(), stopped: false, finishing: false,
      pumping: false, pumpScheduled: false, settled: false,
      queued: pushChannel<T>({ capacity, overflow: analog ? 'replace-latest' : overflow }),
    };
    currentSession = session;

    const activate = () => {
      if (session.stopped || currentSession !== session) return;
      session.execution = internalRuntime.beginExecution(state, options.name, internalRuntime.diagnostics.originOf(state));
      let connected!: (setup?: Promise<void>) => void;
      // Install the setup barrier before connect() can synchronously complete,
      // fail, or reenter disposal.
      session.ready = new Promise<void>(resolve => { connected = resolve; });
      const sink: PushSink<T> = {
        push: value => next(session, value),
        fail: reason => fail(session, reason),
        complete: () => {
          if (session.stopped || session.finishing || closed) return;
          session.finishing = true;
          session.queued.complete();
          finishComplete(session);
        },
      };
      try {
        const result = connect(sink, session.controller.signal);
        if (isPromiseLike(result)) {
          connected(Promise.resolve(result).then(
            value => {
              session.cleanup = value as Session<T>['cleanup'];
              session.settled = true;
            },
            reason => fail(session, reason),
          ));
        } else {
          session.cleanup = typeof result === 'function' ? result : undefined;
          session.settled = true;
          connected();
        }
      } catch (error) {
        connected();
        fail(session, error);
      }
    };

    // Serialize reconnection behind asynchronous teardown of the old producer.
    if (cleanupBarrier) void cleanupBarrier.then(activate, activate);
    else activate();
  };

  const endIfIdle = (): Promise<void> | undefined => {
    if (listeners.size || consumer || !currentSession) return;
    return stopSession(currentSession);
  };

  const instance = state;
  Object.defineProperties(instance, {
    name: { value: options.name, configurable: true, enumerable: true },
    subscriberCount: { get: () => listeners.size + (consumer ? 1 : 0), configurable: true },
    // The returned value is a Readable. Shadow the underlying writable surface
    // so external consumers cannot overwrite the atom state or corrupt the
    // listener/channel synchronization.
    next: { value: undefined, configurable: true },
    set: { value: undefined, configurable: true },
    fail: { value: undefined, configurable: true },
    recover: { value: undefined, configurable: true },
    clearError: { value: undefined, configurable: true },
  });

  instance.subscribe = (callback, deliveryOptions?: DeliveryBudgetOptions) => {
    const current = lastDelivery;
    if (closed || completed) {
      if (!closed && !terminalPending && callback && current && !failed) {
        try {
          const replay = callback(current.value, current.previous);
          if (replay && typeof (replay as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(replay).catch(error => { reportListenerError(error); });
          }
        } catch (error) {
          reportListenerError(error);
        }
      }
      return createSubscription();
    }
    const listener: Listener<T> = { callback };
    if (deliveryOptions) listener.budget = new DeliveryBudget<ListenerDelivery<T>>(deliveryOptions);
    listeners.add(listener);
    const subscription = createSubscription(() => {
      listeners.delete(listener);
      listener.budget?.clear();
      return endIfIdle();
    });

    if (callback && current && !failed) {
      if (listener.budget) {
        // Replay goes through the same budget so a bounded consumer keeps one
        // deterministic delivery path from the start.
        try {
          if (listener.budget.enqueue({ value: current.value, previous: current.previous })) {
            drainListener(listener);
          }
        } catch (error) {
          reportListenerError(error);
        }
      } else {
        try {
          const replay = callback(current.value, current.previous);
          if (replay && typeof (replay as PromiseLike<unknown>).then === 'function') {
            listener.replay = Promise.resolve(replay)
              .then(() => {}, error => { reportListenerError(error); });
          }
        } catch (error) {
          reportListenerError(error);
        }
      }
    }
    startSession();
    return subscription;
  };

  instance[Symbol.asyncIterator] = () => {
    if (closed || completed || consumer) {
      let failure = failed;
      let cleanup = !closed && terminalPending ? terminalCleanup : undefined;
      return {
        next: async () => {
          const pending = cleanup;
          cleanup = undefined;
          if (pending) await pending;
          const error = failure;
          failure = undefined;
          if (error) throw error;
          return DONE;
        },
        return: async () => {
          cleanup = undefined;
          failure = undefined;
          return DONE;
        },
        throw: async (reason?: unknown) => {
          cleanup = undefined;
          failure = undefined;
          throw normalizeError(reason);
        },
      };
    }
    const it = {
      channel: pushChannel<T>({
        capacity, overflow: analog ? 'replace-latest' : 'block', replayFailure: true,
      }),
      closed: false,
    };
    consumer = it;
    startSession();
    const resumePump = () => {
      if (currentSession?.queued.length) schedulePump(currentSession);
    };
    const iterator: StreamixSource<T> = {
      next() {
        const pending = it.channel.next();
        resumePump();
        return pending;
      },
      hasBufferedEvents() {
        const session = currentSession;
        // While the pump awaits asynchronous listener delivery it owns the
        // backlog and pollSync cannot take over; report the same unavailable
        // state instead of claiming buffered events.
        if (session?.pumping) return false;
        return !it.closed && (it.channel.hasBufferedEvents() || (session?.queued.length ?? 0) > 0);
      },
      pollSync() {
        const buffered = it.channel.pollSync();
        if (buffered.status === 'available') {
          if (!buffered.result.done) resumePump();
          return buffered;
        }

        // Preserve already-queued demand and in-flight subscriber delivery.
        const session = currentSession;
        if (!session?.queued.length || session.pumping || it.channel.hasPendingPull()) return buffered;
        let result: SyncPoll<T> = buffered;
        void pump(session, item => { result = { status: 'available', result: item }; });
        return result;
      },
      return: async () => {
        if (it.closed) return DONE;
        it.closed = true;
        if (consumer === it) consumer = null;
        const closing = it.channel.return();
        const cleanup = endIfIdle();
        if (currentSession) schedulePump(currentSession);
        await closing;
        await cleanup;
        return DONE;
      },
      throw: async (reason: unknown) => {
        it.closed = true;
        if (consumer === it) consumer = null;
        const closing = it.channel.throw(reason);
        const cleanup = endIfIdle();
        if (currentSession) schedulePump(currentSession);
        try { return await closing; }
        finally { await cleanup; }
      },
    };
    return iterator;
  };

  instance.dispose = () => {
    if (disposal) return disposal;
    let finish!: (cleanup: Promise<void>) => void;
    disposal = new Promise<void>(resolve => { finish = resolve; });
    void disposal.catch(() => {});
    closed = true;
    completed = true;
    if (terminalSession) finishExecution(terminalSession, 'cancel');
    terminalSession = undefined;
    completionListeners.clear();
    listeners.clear();
    if (consumer) {
      const it = consumer;
      consumer = null;
      it.closed = true;
      // Pending reads reject on source disposal; subsequent reads complete.
      void it.channel.throw(new Error('Source disposed')).catch(() => {});
    }
    const cleanup = currentSession ? stopSession(currentSession) : terminalCleanup ?? cleanupBarrier;
    finish(Promise.all([cleanup, baseDispose()]).then(() => {}));
    return disposal;
  };

  bindProducerCompletion(instance, {
    get completed() { return completed && !terminalPending && !closed && !failed; },
    onComplete(listener) {
      completionListeners.add(listener);
      return () => { completionListeners.delete(listener); };
    },
  });
  if (analog) (instance as any)[ANALOG_DELIVERY] = true;
  return instance;
}
