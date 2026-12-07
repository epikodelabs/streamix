import type { Readable } from "./atom";
import { ANALOG_DELIVERY, blockOnIteratorDrain, getProducerCompletion } from "./delivery";
import { DONE, type MaybePromise } from "./operator";
import { REPLAY_ITERATOR } from './replay';
import { hasAtomEmitted } from "./scope";
import { pushChannel } from "../primitives/push-channel";
import type { Subscription } from "./subscription";
import { createSourceReadiness, type SourceCapabilities, type SyncPoll } from "../utils/source-protocol";

export interface IterateOptions {
  /**
   * Whether a Readable's current value should be delivered when iteration starts.
   * Defaults to true. Internal adapters can disable this when they already
   * captured the same current value and only need future emissions.
   */
  replayCurrent?: boolean;
}

/**
 * Creates an async iterable from an atom.
 *
 * Yields the current value immediately, then yields subsequent values
 * whenever the atom emits. Producer completion and atom disposal end
 * iteration after buffered values drain.
 * Concurrent next() calls receive values in call order. If the source fails,
 * buffered values drain before the error, and all waiting reads reject.
 * Explicit return() discards buffered values and ends all waiting reads.
 *
 * @param source - The atom or async iterable to iterate over.
 * @returns An async iterable iterator that yields source values.
 *
 * @example
 * ```ts
 * const a = atom(0);
 * setTimeout(() => a.next(1), 10);
 * setTimeout(() => a.next(2), 20);
 * setTimeout(() => a.dispose(), 30);
 *
 * for await (const value of iterate(a)) {
 *   console.log(value); // 0, 1, 2
 * }
 * ```
 */
export function iterate<T>(
  source: Readable<T> | AsyncIterable<T>,
  options?: IterateOptions,
): AsyncIterableIterator<T> {
  if (!("type" in source) || (source as any).type !== "atom") {
    return source as AsyncIterableIterator<T>;
  }

  const atom = source as Readable<T>;
  // Explicit disposal wins over replay: a disposed shareReplay pipeline must
  // not expose its cached values to a late iterator. The regular iterator path
  // below still supplies the source-capability probes.
  const replay = atom.disposed ? undefined : (atom as any)[REPLAY_ITERATOR]?.();
  if (replay) return replay;
  const conflate = (atom as any)[ANALOG_DELIVERY] === true;

  const completion = getProducerCompletion(atom);
  let initialized = false;
  let initializing = false;
  let finished = false;
  let stopCompletion: (() => void) | undefined;
  let stopDisposal: (() => void) | undefined;
  const sourceEnded = () => done || finished || atom.disposed || completion?.completed === true;
  const channel = pushChannel<T>({ conflate, rejectPendingOnFailure: true });
  let releaseBackpressure: (() => void) | undefined;
  const releaseBuffer = () => {
    releaseBackpressure?.();
    releaseBackpressure = undefined;
  };
  let done = false;
  const readiness = createSourceReadiness();
  let finish: (() => MaybePromise<void>) | undefined;
  let teardown: MaybePromise<void>;
  let errorUnsubscribe: Subscription | undefined;

  const notifyPush = () => {
    if (!initializing) readiness.notify();
  };

  const subscribeToSource = () => {
    let subscribing = true;
    const unsubscribe = atom.subscribe((value) => {
      if (done || finished) return;
      if (options?.replayCurrent === false && subscribing) return;
      channel.push(value);
      if (channel.length > 0) releaseBackpressure ??= blockOnIteratorDrain(atom);
      // Initial replay happens inside subscribe(), before error and disposal
      // handlers are installed. Let the initiating read receive that replay;
      // reentering pollSync here would observe a partially initialized iterator.
      if (!subscribing) notifyPush();
    });
    subscribing = false;

    finish = () => {
      if (finished) return teardown;
      finished = true;
      releaseBuffer();
      if (!done) {
        const error = atom.error;
        if (error) channel.fail(error);
        else channel.complete();
      }
      // Remove ourselves from the atom's dispose handlers: iteration can end
      // (return()/error) long before the atom is disposed, and every finished
      // iterator left here would otherwise leak until the atom's disposal.
      stopDisposal?.();
      stopDisposal = undefined;
      stopCompletion?.();
      stopCompletion = undefined;
      errorUnsubscribe?.();
      errorUnsubscribe = undefined;
      teardown = unsubscribe();
      notifyPush();
      return teardown;
    };

    if (done) {
      finish();
      return;
    }
    stopDisposal = completion?.onDispose?.(() => { finish?.(); });
    errorUnsubscribe = atom.onError(() => {
      if (!done) finish?.();
    });
    if (finished) {
      errorUnsubscribe?.();
      errorUnsubscribe = undefined;
    } else {
      stopCompletion = completion?.onComplete(() => { finish?.(); });
      if (finished) { stopCompletion?.(); stopCompletion = undefined; }
    }
    if (atom.disposed && !finished) finish();
  };

  const ensureInit = () => {
    if (initialized) return;
    initialized = true;
    initializing = true;
    try {
      subscribeToSource();
    } catch (error) {
      done = true;
      releaseBuffer();
      void channel.throw(error).catch(() => {});
      finish?.();
      throw error;
    } finally {
      initializing = false;
    }
  };

  const poll = (): SyncPoll<T> => {
    if (done) return { status: "available", result: DONE };
    ensureInit();
    if (done) return { status: "available", result: DONE };
    if (initializing) return { status: "unavailable" };

    const result = channel.pollSync();
    if (channel.length === 0) releaseBuffer();
    if (result.status === 'available' && result.result.done) done = true;
    return result;
  };

  const iterator: AsyncIterableIterator<T> & SourceCapabilities<T> = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      try {
        if (initialized || done) {
          const polled = poll();
          if (polled.status === "available") return Promise.resolve(polled.result);
        }
      } catch (error) { return Promise.reject(error); }

      // Reserve demand before subscribing, because startup may reenter next().
      const pending = channel.next();
      try { ensureInit(); }
      catch (error) { void pending.catch(() => {}); return Promise.reject(error); }
      return pending;
    },
    async return() {
      const wasDone = done;
      done = true;
      void channel.return();
      releaseBuffer();
      if (finish) await finish();
      else if (!wasDone) notifyPush();
      return DONE;
    },
    pollSync: poll,

    // Held values only — terminal completion is reported by `isTerminal`.
    hasBufferedEvents(): boolean {
      if (done) return false;
      if (channel.hasBufferedEvents()) return true;
      // Before the first poll nothing is subscribed yet, but the atom's
      // current state is still synchronously deliverable: subscription
      // replays an emitted current value (unless disabled) and reports a
      // pending error. Report that state as held so the readiness and
      // terminal probes agree with what `pollSync()` will produce.
      if (initialized) return false;
      if (atom.error !== undefined) return true;
      return options?.replayCurrent !== false && !atom.disposed &&
        atom.hasValue && hasAtomEmitted(atom);
    },

    snapshotBufferedValues: channel.snapshotBufferedValues,

    // Terminal means the source stopped producing, not that its output has
    // drained: accepted values and a queued error still follow buffered
    // delivery (see #275), so this probe may be `true` while
    // `hasBufferedEvents()` is too. `pollSync()` remains the authority on
    // what can be delivered right now.
    isTerminal(): boolean {
      return sourceEnded();
    },

    onReady: readiness.onReady,
  };

  return iterator;
}
