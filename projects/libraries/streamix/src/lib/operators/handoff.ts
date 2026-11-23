import { createOperator, DONE, normalizeError } from '../atoms';
import { __streamixBeginLifetime } from '../runtime/introspection-hooks';
import { createAsyncPushable } from '../utils';
import { ɵDisposalQueue } from '../utils/disposal';

/**
 * Hooks that {@link handoff} uses to build, validate, and release the
 * resources it swaps in.
 */
export interface HandoffOptions<T, R> {
  /** Wait for superseded work even after normal completion. Use for owner-scoped resources. */
  awaitSupersededOnCompletion?: boolean;
  /**
   * Builds the resource for a source value — for example, starts loading an
   * image, opening a connection, or mounting a worker.
   *
   * Runs while the previous resource is still active. The signal aborts when
   * a newer source value makes this one stale; use it to cancel in-flight
   * work. Created resources are released through {@link dispose}, not here.
   */
  prepare(value: T, signal: AbortSignal): Promise<R> | R;
  /**
   * Resolves when the prepared resource is safe to use — for example, after
   * an image decodes, a connection opens, or a component mounts.
   *
   * The resource enters the output only after this settles successfully.
   * Rejecting disposes the resource and fails the output while this value is
   * still the latest. The resolved value is ignored.
   */
  ready(resource: R, signal: AbortSignal): Promise<unknown> | unknown;
  /**
   * Releases a resource after it is replaced, superseded, or failed, or when
   * the output completes. Each prepared resource is disposed at most once.
   * Cleanup failures reach the consumer through completion or explicit teardown.
   */
  dispose(resource: R): Promise<void> | void;
}

/**
 * Keeps one live resource active and swaps it for the next one only after the
 * replacement is ready.
 *
 * Think of it as double buffering for resources: while source value `b` is
 * being prepared, the resource built for `a` stays active and in use. When
 * `b` passes `ready`, it is emitted and the resource for `a` is disposed.
 * If a newer value arrives before a provisional resource is ready, that work
 * is aborted through its signal and the half-built resource is disposed
 * without ever being emitted — latest wins.
 *
 * The source is the stream passed to `pipe`; `handoff` is the operator
 * applied to it. Source values are not retained: each value is handed to
 * `prepare`, and only prepared resources are kept — the active one plus any
 * replacement still being prepared.
 *
 * Lifecycle of one source value:
 *
 * 1. `prepare(value, signal)` builds the replacement; the current resource
 *    stays active.
 * 2. `ready(resource, signal)` validates it.
 * 3. The resource is emitted downstream and becomes active.
 * 4. The resource it replaced is disposed.
 *
 * ```
 * source    a ───────── b ───────── c ────────►
 * prepare   ├─ a         ├─ b         ├─ c
 * ready     │    ✓ a     │    ✓ b     │    ✓ c
 * emit      │    a       │    b       │    c
 * dispose   │            │    a       │    b
 * ```
 *
 * A rejection from `prepare` or `ready` fails the output only while its value
 * is still the latest. When the source ends normally, the latest replacement
 * can finish preparing and be emitted before the output completes and
 * disposes the active resource.
 *
 * ## Cooperation requirements
 *
 * `prepare` and `ready` should honor their abort signal. The latest hooks
 * gate normal completion. Cancellation aborts pending work and closes reads
 * immediately. Only one pending next() call is supported. Awaiting cancellation also waits for outstanding preparations
 * and resource disposal. After normal completion, superseded preparations
 * may settle in the background. Set `awaitSupersededOnCompletion` when the
 * resources depend on an owning session that will be closed.
 *
 * Typical scenarios:
 *
 * - Swapping the displayed image or video without blanking the screen while
 *   the next one loads.
 * - Replacing a connection, worker, or route view only after the replacement
 *   is ready, keeping the old one live until then.
 * - Cancelling stale preparations when the user changes selection quickly.
 *
 * Use {@link switchMap} instead when each source value expands into a stream
 * of values rather than one disposable resource.
 *
 * @typeParam T - The type of values emitted by the source stream.
 * @typeParam R - The type of the prepared resource emitted downstream.
 * @param options - Preparation, readiness, and disposal hooks.
 * @returns An operator that emits the latest resource that passed `ready`.
 *
 * @example
 * ```ts
 * // `selectedUrl` is the source stream of values to hand off from.
 * const selectedUrl = atom('/image-a.png');
 *
 * const displayed = pipe(selectedUrl, handoff({
 *   prepare: (url, signal) => loadImage(url, signal),
 *   ready: (image) => image.decode(),
 *   dispose: (image) => image.close(),
 * }));
 *
 * // The old image stays on screen until the new one is decoded.
 * selectedUrl.set('/image-b.png');
 * ```
 */
export function handoff<T, R>(options: HandoffOptions<T, R>) {
  return createOperator<T, R>('handoff', function (this, source) {
    const operator = this;
    const output = createAsyncPushable<R>();
    let stopped = false, sourceDone = false, generation = 0;
    // A delivered resource stays active until its replacement is ready. A
    // ready resource can also wait unread in the output; it is coalesced with
    // newer replacements instead of being delivered after disposal.
    let active: R | undefined, unread: R | undefined;
    let hasActive = false, hasUnread = false;
    let activeController: AbortController | undefined;
    let unreadController: AbortController | undefined;
    let pendingController: AbortController | undefined;
    let waiting = false;
    let pendingRead = false;
    let outputClosePending = false;
    let latestPending = false;
    let closing: Promise<void> | undefined;
    const preparations = new Set<Promise<void>>();
    const disposals = new ɵDisposalQueue();
    const trackPreparation = (work: Promise<void>) => {
      const task = work.catch(() => {});
      preparations.add(task);
      void task.then(() => preparations.delete(task));
    };
    const dispose = (value: R) => disposals.track(Promise.resolve().then(() => options.dispose(value)));
    const releaseActive = () => {
      if (!hasActive) return;
      const previous = active as R;
      active = undefined;
      hasActive = false;
      activeController?.abort();
      activeController = undefined;
      dispose(previous);
    };
    const releaseUnread = () => {
      if (!hasUnread) return;
      const previous = unread as R;
      unread = undefined;
      hasUnread = false;
      unreadController?.abort();
      unreadController = undefined;
      dispose(previous);
    };
    const stop = (closeSource = true, keepUnread = false) => {
      if (closing) return closing;
      stopped = true;
      generation++;
      // Only provisional work is cancelled here. The active resource keeps
      // its lifetime signal until it is actually replaced or released.
      pendingController?.abort();
      pendingController = undefined;
      closing = Promise.resolve().then(async () => {
        releaseActive();
        if (!keepUnread) releaseUnread();
        if (closeSource) disposals.run(() => source.return?.());
        if (closeSource || options.awaitSupersededOnCompletion) await Promise.all(preparations);
        await disposals.wait();
      });
      return closing;
    };
    const fail = (error: unknown) => {
      if (stopped) return;
      void stop().catch(() => {});
      output.fail(normalizeError(error));
    };
    const finish = () => {
      if (stopped || !sourceDone || latestPending) return;
      // A delivered resource can be released at completion as documented. An
      // undelivered one stays alive until the consumer reads it or tears the
      // output down, so it is never observed after disposal.
      if (hasUnread) outputClosePending = true;
      void stop(false, true).then(() => {
        if (!hasUnread) output.dispose();
      }, error => output.fail(normalizeError(error)));
    };
    void (async () => {
      try {
        while (!stopped) {
          const item = await source.next();
          if (stopped || item.done) break;
          // Supersede only the provisional work. The active resource remains
          // live until its replacement passes readiness.
          pendingController?.abort();
          const prepared = new AbortController();
          pendingController = prepared;
          const signal = prepared.signal;
          const version = ++generation;
          latestPending = true;
          const lifetime = __streamixBeginLifetime(operator);
          lifetime?.start();
          trackPreparation(Promise.resolve().then(async () => {
            if (signal.aborted || stopped) { lifetime?.finish('cancel'); return; }
            let resource: R;
            try { resource = await options.prepare(item.value, signal); }
            catch (error) { lifetime?.finish('error'); if (!signal.aborted && version === generation) fail(error); return; }
            if (signal.aborted || stopped || version !== generation) { lifetime?.finish('cancel'); dispose(resource); return; }
            try { await options.ready(resource, signal); }
            catch (error) { lifetime?.finish('error'); dispose(resource); if (!signal.aborted && version === generation) fail(error); return; }
            if (signal.aborted || stopped || version !== generation) { lifetime?.finish('cancel'); dispose(resource); return; }
            if (pendingController === prepared) pendingController = undefined;

            // A newer resource supersedes any unread buffered one. Disposing
            // it here is safe: it was never handed to the consumer.
            releaseUnread();
            releaseActive();

            if (waiting) {
              waiting = false;
              active = resource;
              hasActive = true;
              activeController = prepared;
              output.push(resource);
            } else {
              // Hold the resource locally; pushing it into the output buffer
              // would make it undeliverable-after-disposal once superseded.
              unread = resource;
              hasUnread = true;
              unreadController = prepared;
            }
            lifetime?.output();
            lifetime?.finish('complete');
          }).finally(() => {
            if (version === generation) {
              latestPending = false;
              finish();
            }
          }));
        }
        sourceDone = true;
        finish();
      } catch (error) { fail(error); }
    })();
    return {
      next: () => {
        if (pendingRead) return Promise.reject(new TypeError('handoff() already has a pending next()'));
        if (hasUnread) {
          // A buffered resource is delivered even after the source completed.
          const resource = unread as R;
          active = resource;
          hasActive = true;
          activeController = unreadController;
          unread = undefined;
          hasUnread = false;
          unreadController = undefined;
          if (outputClosePending) {
            outputClosePending = false;
            output.dispose();
          }
          return Promise.resolve({ done: false, value: resource });
        }
        if (!stopped) waiting = true;
        pendingRead = true;
        return output.next().then(result => {
          waiting = false;
          pendingRead = false;
          if (result.done) {
            releaseActive();
            releaseUnread();
          }
          return result;
        }, error => {
          waiting = false;
          pendingRead = false;
          throw error;
        });
      },
      async return() {
        const teardown = stop();
        releaseActive();
        releaseUnread();
        output.dispose();
        await teardown;
        return DONE;
      },
      async throw(error: unknown) {
        const failure = normalizeError(error);
        fail(failure);
        releaseActive();
        releaseUnread();
        try { await stop(); }
        catch (cleanupError) {
          throw new AggregateError([failure, cleanupError], 'Handoff and cleanup failed', { cause: failure });
        }
        throw failure;
      },
    };
  });
}
