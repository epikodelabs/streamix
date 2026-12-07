import { createOperator, DONE, type Operator } from "../atoms";
import { normalizeError } from "../atoms";
import { COMPLETED_REPLAY } from '../atoms/replay';
import { ɵcreateDisposer } from '../utils/disposal';
import { pushChannel, type PushChannel } from '../primitives/push-channel';

/**
 * Creates a stream operator that shares a single subscription to the source stream
 * and replays a specified number of past values to new subscribers.
 *
 * This operator multicasts the source stream, ensuring that multiple downstream
 * consumers can receive values from a single source connection. Late subscribers
 * receive the retained replay values before continuing with live emissions.
 * Overlapping reads on the same iterator are fulfilled in request order.
 * The cache survives natural completion, including subsequent iteration of a
 * completed `pipe()`. If all consumers cancel before completion, the upstream
 * disconnects; a later `apply(source)` replays the cache and reconnects.
 *
 * This is useful for:
 * - Preventing redundant execution of a source stream (e.g. a network request).
 * - Providing a "state history" to late subscribers.
 *
 * @template T The type of the values in the stream.
 * @param bufferSize A non-negative safe integer, or `Infinity` (the default).
 * Zero disables replay while still sharing live emissions.
 * @throws {RangeError} If bufferSize is fractional, negative, NaN, or an unsafe integer.
 * @returns An `Operator` instance that can be used in a stream's `pipe` method.
 */
export function shareReplay<T = any>(bufferSize: number = Infinity) {
  if (bufferSize !== Infinity && (!Number.isSafeInteger(bufferSize) || bufferSize < 0)) {
    throw new RangeError('shareReplay bufferSize must be a non-negative safe integer or Infinity');
  }
  let isConnected = false;
  let sourceIterator: AsyncIterator<T> | null = null;
  let activeConnection: symbol | null = null;

  const replay: T[] = [];
  let replayHead = 0;

  let completed = false;
  let errorValue: Error | undefined;

  type Subscriber = { done: boolean; channel: PushChannel<T> };

  const subscribers = new Set<Subscriber>();

  const pushReplay = (value: T) => {
    if (bufferSize === 0) return;
    if (replay.length < bufferSize) {
      replay.push(value);
    } else {
      replay[replayHead] = value;
      replayHead = (replayHead + 1) % bufferSize;
    }
  };

  const snapshotReplay = (): T[] => replayHead === 0
    ? replay.slice()
    : replay.slice(replayHead).concat(replay.slice(0, replayHead));

  const broadcastValue = (value: T) => {
    for (const subscriber of subscribers) {
      if (!subscriber.done) subscriber.channel.push(value);
    }
  };

  const broadcastTerminal = () => {
    for (const subscriber of subscribers) {
      if (errorValue !== undefined) subscriber.channel.fail(errorValue);
      else subscriber.channel.complete();
    }
    // Each reader still owns its buffered replay/live prefix.
    subscribers.clear();
  };

  const closeSource = async (source: AsyncIterator<T>) => {
    try { await source.return?.(); } catch { /* Best-effort upstream teardown. */ }
  };

  const disconnect = (it: AsyncIterator<T>) => {
    sourceIterator = null;
    isConnected = false;
    activeConnection = null;
    return it.return?.();
  };

  const connectSource = (source: AsyncIterator<T>) => {
    const connection = Symbol("shareReplayConnection");
    sourceIterator = source;
    isConnected = true;
    activeConnection = connection;
    void (async () => {
      try {
        while (true) {
          const result = await source.next();
          if (activeConnection !== connection) return;
          if (result.done) break;
          pushReplay(result.value);
          broadcastValue(result.value);
        }
      } catch (err) {
        if (activeConnection !== connection) return;
        errorValue = normalizeError(err);
      } finally {
        if (activeConnection !== connection) {
          return;
        }

        sourceIterator = null;
        completed = true;
        isConnected = false;
        activeConnection = null;
        broadcastTerminal();
      }
    })();
  };

  const operator = createOperator<T, T>('shareReplay', function (this: Operator, source) {
    let initialized = false;
    const subscriber: Subscriber = {
      done: false,
      channel: pushChannel<T>({ rejectPendingOnFailure: true }),
    };

    const cleanup = ɵcreateDisposer(queue => {
      if (subscriber.done) return;
      subscriber.done = true;
      void subscriber.channel.return();
      subscribers.delete(subscriber);
      const upstream = sourceIterator;
      if (subscribers.size === 0 && upstream) {
        queue.run(() => disconnect(upstream));
      } else if (subscribers.size === 0 && !initialized) {
        // Returned before the first next(): connectSource never ran, but the
        // upstream iterator was already acquired by pipe().
        queue.run(() => closeSource(source));
      }
    });

    const read = (): IteratorResult<T> | Promise<IteratorResult<T>> => {
      try {
        const poll = subscriber.channel.pollSync();
        if (poll.status === 'available') {
          // Completion is not settled until upstream teardown settles.
          if (poll.result.done) return cleanup().then(() => poll.result);
          return poll.result;
        }
        return subscriber.channel.next().then(async result => {
          if (result.done) await cleanup();
          return result;
        }, async error => {
          await cleanup();
          throw error;
        });
      } catch (error) {
        void cleanup();
        throw error;
      }
    };

    const iterator: AsyncIterator<T> = {
      async next() {
        if (subscriber.done) return DONE;
        if (initialized) return read();

        initialized = true;
        for (const value of snapshotReplay()) subscriber.channel.push(value);
        if (!completed) subscribers.add(subscriber);
        else if (errorValue !== undefined) subscriber.channel.fail(errorValue);
        else subscriber.channel.complete();

        // Register the first request before invoking any upstream code that
        // could re-enter next(). Closing an unused source cannot block reads.
        try {
          return read();
        } finally {
          if (!completed && !isConnected) connectSource(source);
          else if (source !== sourceIterator) void closeSource(source);
        }
      },

      async return(value?: any) {
        await cleanup();
        return { value, done: true } as IteratorResult<T>;
      },

      async throw(err: any) {
        const error = normalizeError(err);
        try { await cleanup(); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Replay and cleanup failed', { cause: error });
        }
        throw error;
      }
    };

    return iterator;
  });
  return Object.assign(operator, {
    [COMPLETED_REPLAY]: () => completed
      ? operator.apply({ next: async () => DONE })
      : undefined,
  });
}
