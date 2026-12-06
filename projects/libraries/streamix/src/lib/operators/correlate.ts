import { createOperator, DONE, isPromiseLike, normalizeError } from '../atoms';
import { BOUNDED_ITERATION } from '../atoms/delivery';
import { toAsyncIterable, type PipeInput } from '../atoms/pipe';
import { from } from '../factories';
import { __streamixBeginLifetime, type StreamixLifetimeOutcome } from '../runtime/introspection-hooks';
import {isAsyncIterable, isIterable} from '../utils';
import { pushChannel } from "../primitives/push-channel";

/** Largest delay accepted by platform timers without 32-bit overflow. */
const MAX_TIMER_DELAY = 2_147_483_647;

/** Configuration for {@link correlate}. */
export interface CorrelateOptions<Q, A, K> {
  /** Extracts the correlation key from an outgoing request. */
  requestKey(request: Q): K;
  /** Extracts the correlation key from an incoming response. */
  responseKey(response: A): K;
  /**
   * How long, in milliseconds, an outstanding request may wait for its
   * response. Expiry fails the output with `Error('Correlation timed out')`.
   * Must be a nonnegative finite number; validated when the operator is
   * created.
   */
  timeout?: number;
  /**
   * Maximum number of in-flight requests, including matches waiting for
   * output space. Defaults to 1024 and must be a positive safe integer.
   * Request pulls pause at this limit while the response side continues
   * matching outstanding requests.
   */
  maxInFlight?: number;
  /**
   * Maximum number of unmatched early responses retained, keyed by their
   * correlation key. Defaults to 1024; `0` retains none. Must be a
   * nonnegative safe integer; validated when the operator is created.
   */
  earlyLimit?: number;
  /**
   * What to do when a new early response would exceed {@link earlyLimit}.
   * `'drop-oldest'` (default) discards the oldest unmatched response;
   * `'error'` fails the output with `RangeError`. Updating a key that is
   * already retained never overflows.
   */
  earlyOverflow?: 'drop-oldest' | 'error';
}

/** A request paired with the response that shares its correlation key. */
export interface Correlated<Q, A> { request: Q; response: A }

/**
 * Joins outgoing requests with incoming responses using a correlation key.
 *
 * Use this for request/response protocols carried over separate streams — RPC
 * over a socket or message bus, for example — where responses can arrive out
 * of order. Each request is held until its matching response arrives, and the
 * output emits `{ request, response }` pairs.
 *
 * Responses that arrive before their request are retained by key (the latest
 * response per key wins) and matched when that request appears. Retained
 * early responses are bounded by {@link CorrelateOptions.earlyLimit}; overflow
 * drops the oldest unmatched key or fails the output, as configured. A key
 * may have only one outstanding request at a time: emitting another request
 * with the same key before the first is matched fails the output.
 *
 * Applying the operator does not acquire responses or pull either input.
 * The first output pull starts both input pumps, which then run within the
 * configured capacity until completion or cancellation.
 * The output iterator buffers one pair. While it is full, replies to
 * requests already in flight are retained within `maxInFlight`.
 * Returning the output iterator
 * waits for both upstream iterators to close. When used through `pipe()`,
 * a paused async iterator with a buffered value also pauses the pipeline.
 *
 * The output completes when the request stream ends and every pending request
 * has been answered. If the response stream ends while requests are still
 * pending, or a request exceeds the optional timeout, the output fails.
 * Once the response stream has completed, a later request fails immediately
 * instead of waiting forever, because no future response can arrive; a request
 * whose key matches a retained early response is still paired normally.
 *
 * Typical scenarios:
 *
 * - RPC over a shared socket, worker, or message bus where responses arrive
 *   out of order.
 * - Matching commands to acknowledgements by request id.
 * - Accepting responses that arrive before their request.
 *
 * @typeParam Q - The request value type.
 * @typeParam A - The response value type.
 * @typeParam K - The correlation key type.
 * @param responses - Stream, atom, iterable, or promise of incoming
 *   responses.
 * @param options - Key extractors and the optional request timeout.
 * @returns An operator that emits matched request/response pairs.
 *
 * @example
 * ```ts
 * // `outgoing` is the request stream; `incoming` is the response stream.
 * const pairs = pipe(outgoing, correlate(incoming, {
 *   requestKey: request => request.id,
 *   responseKey: response => response.id,
 *   timeout: 5_000,
 * }));
 * ```
 */
export function correlate<Q, A, K>(responses: PipeInput<A>, options: CorrelateOptions<Q, A, K>) {
  // Validate before creating the operator so an invalid configuration cannot
  // acquire the response iterator or start a lifetime.
  if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout < 0)) {
    throw new RangeError('correlate timeout must be a nonnegative finite number');
  }
  if (options.earlyLimit !== undefined &&
      (!Number.isSafeInteger(options.earlyLimit) || options.earlyLimit < 0)) {
    throw new RangeError('correlate earlyLimit must be a nonnegative safe integer');
  }
  const maxInFlight = options.maxInFlight ?? 1024;
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new RangeError('correlate maxInFlight must be a positive safe integer');
  }
  const earlyLimit = options.earlyLimit ?? 1024;
  const earlyOverflow = options.earlyOverflow ?? 'drop-oldest';

  // from() caches synchronous iterables for replay. Normalize them to lazy
  // async iterables here so correlation can bound their consumption too.
  const lazy = (input: PipeInput<A>): PipeInput<A> =>
    typeof input !== 'string' && isIterable(input) && !isAsyncIterable(input)
      ? toAsyncIterable(input)
      : input;

  const operator = createOperator<Q, Correlated<Q, A>>('correlate', function (this, source) {
    const owner = this;
    let responsesLifetime: ReturnType<typeof __streamixBeginLifetime>;
    const output = pushChannel<Correlated<Q, A>>();
    let responseIt: AsyncIterator<A> | undefined;
    let started = false;
    const pending = new Map<K, { request: Q; timer?: ReturnType<typeof setTimeout> }>();
    const early = new Map<K, A>();
    const ready: Correlated<Q, A>[] = [];
    let stopped = false;
    let requestsDone = false;
    let responsesDone = false;
    let change: PromiseWithResolvers<void> | undefined;
    let teardown: Promise<unknown[]> | undefined;
    let terminal: { error?: Error } | undefined;

    const waitForChange = () => (change ??= Promise.withResolvers<void>()).promise;
    const notify = () => {
      const waiting = change;
      change = undefined;
      waiting?.resolve();
    };

    const stop = (reason: StreamixLifetimeOutcome): Promise<unknown[]> => {
      if (teardown) return teardown;
      stopped = true;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      early.clear();
      teardown = Promise.allSettled([
        Promise.resolve().then(() => source.return?.()),
        Promise.resolve().then(() => responseIt?.return?.()),
      ]).then(results => results.flatMap(result => result.status === 'rejected' ? [result.reason] : []));
      notify();
      responsesLifetime?.finish(reason);
      return teardown;
    };

    const cleanupError = (errors: unknown[], primary?: Error): Error | undefined => {
      if (errors.length === 0) return primary;
      if (primary) return new AggregateError([primary, ...errors], primary.message, { cause: primary });
      if (errors.length === 1) return normalizeError(errors[0]);
      return new AggregateError(errors, 'correlate cleanup failed');
    };

    const flushOutput = (): void => {
      if (ready.length > 0 && !output.hasBufferedEvents()) {
        output.push(ready.shift()!);
      }
      if (ready.length === 0 && terminal) {
        const { error } = terminal;
        terminal = undefined;
        if (error) output.fail(error);
        else output.complete();
      }
    };
    const finish = (primary?: Error): void => {
      void stop(primary ? 'error' : 'complete').then(errors => {
        terminal = { error: cleanupError(errors, primary) };
        flushOutput();
      });
    };
    const fail = (error: unknown): void => {
      if (!stopped) finish(normalizeError(error));
    };
    const complete = (): void => {
      if (!stopped && requestsDone && pending.size === 0) finish();
    };
    const publish = (request: Q, response: A): void => {
      ready.push({ request, response });
      flushOutput();
      responsesLifetime?.output();
      notify();
    };
    const retainEarly = (key: K, response: A): void => {
      if (!early.has(key) && early.size >= earlyLimit) {
        if (earlyOverflow === 'error') throw new RangeError('correlate early response capacity exceeded');
        if (earlyLimit === 0) return;
        const oldest = early.keys().next();
        if (!oldest.done) early.delete(oldest.value);
      }
      early.set(key, response);
    };

    const start = () => {
      if (started || stopped) return;
      started = true;
      try {
        responsesLifetime = __streamixBeginLifetime(owner);
        responsesLifetime?.start();
        const responseSource = isPromiseLike(responses) ? Promise.resolve(responses).then(lazy) : lazy(responses);
        responseIt = from<A>(responseSource)[Symbol.asyncIterator]();
      } catch (error) {
        fail(error);
        return;
      }
      const response = responseIt;
      if (stopped) return;
      void (async () => {
        try {
          while (!stopped) {
            // A full output pauses speculation, but reading replies for
            // pending requests still clears their timers.
            while (!stopped && pending.size === 0 && output.hasBufferedEvents()) await waitForChange();
            if (stopped) return;
            const result = await response.next();
            if (stopped) return;
            if (result.done) break;
            const key = options.responseKey(result.value);
            if (stopped) return;
            const match = pending.get(key);
            if (!match) {
              retainEarly(key, result.value);
              continue;
            }
            pending.delete(key);
            clearTimeout(match.timer);
            publish(match.request, result.value);
            complete();
          }
          if (stopped) return;
          responsesDone = true;
          if (pending.size) fail(new Error('Response source completed with outstanding requests'));
        } catch (error) {
          fail(error);
        }
      })();

      void (async () => {
        try {
          while (!stopped) {
            while (!stopped && (pending.size + ready.length >= maxInFlight || output.hasBufferedEvents())) await waitForChange();
            if (stopped) return;
            const item = await source.next();
            if (stopped) return;
            if (item.done) break;
            const key = options.requestKey(item.value);
            if (stopped) return;
            if (pending.has(key)) throw new Error('Duplicate outstanding correlation key');
            if (early.has(key)) {
              const response = early.get(key) as A;
              early.delete(key);
              publish(item.value, response);
              continue;
            }
            if (responsesDone) throw new Error('Response source completed with outstanding requests');
            const entry: { request: Q; timer?: ReturnType<typeof setTimeout> } = { request: item.value };
            pending.set(key, entry);
            if (options.timeout !== undefined) {
              // Longer delays overflow the platform timer and fire immediately.
              entry.timer = setTimeout(() => fail(new Error('Correlation timed out')), Math.min(options.timeout, MAX_TIMER_DELAY));
            }
            notify();
          }
          if (stopped) return;
          requestsDone = true;
          complete();
        } catch (error) {
          fail(error);
        }
      })();
    };

    return {
      next() {
        const result = output.next();
        start();
        flushOutput();
        notify();
        return result;
      },
      async return() {
        const closing = stop('cancel');
        ready.length = 0;
        await output.return?.();
        const failure = cleanupError(await closing);
        if (failure) throw failure;
        return DONE;
      },
      async throw(error: unknown) {
        const primary = normalizeError(error);
        fail(primary);
        throw cleanupError(await stop('error'), primary);
      },
    };
  });
  return Object.assign(operator, { [BOUNDED_ITERATION]: true });
}
