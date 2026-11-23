import { DONE } from "../atoms";
import { normalizeError } from "../atoms/atom";
import type { Readable } from "../atoms/atom";
import type { SyncPoll } from "./source-protocol";

/**
 * Shared queue item structure used across all async iterator implementations
 */
export interface QueueItem<T> {
  result: IteratorResult<T>;
}

/**
 * Pending error state
 */
export interface PendingError {
  err: any;
}

/**
 * Core state management for async iterators with pull/push coordination
 */
export class AsyncIteratorState<T> {
  readonly queue: QueueItem<T>[] = [];
  readonly backpressureQueue: Array<() => void> = [];
  
  readonly pulls: Array<{ resolve(result: IteratorResult<T>): void; reject(error: unknown): void }> = [];
  pendingError: PendingError | null = null;
  completed = false;

  /**
   * Check if there are any buffered values, errors, or completion
   */
  hasBufferedValues(): boolean {
    return this.queue.length > 0 || this.pendingError != null || this.completed;
  }

  /**
   * Clear all pending resolvers and backpressure
   */
  clear(): void {
    for (const pull of this.pulls.splice(0)) pull.resolve(DONE);
    for (const resolve of this.backpressureQueue) {
      resolve();
    }
    this.backpressureQueue.length = 0;
  }

  /**
   * Mark as completed and clear state
   */
  markCompleted(): void {
    this.completed = true;
    this.pendingError = null;
    this.queue.length = 0;
    this.clear();
  }

  /**
   * Enqueue a value
   */
  enqueueValue(value: T): void {
    this.queue.push({ 
      result: { done: false, value }
    });
  }

  /**
   * Enqueue completion
   */
  enqueueCompletion(): void {
    this.queue.push({ 
      result: DONE
    });
  }
}

/**
 * Synchronous poll over an iterator state - implements the protocol's
 * `pollSync` semantics: a buffered value or completion is `available`, a
 * pending error throws, an empty non-completed state is `unavailable`.
 */
export function syncPull<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onDone?: () => void
): SyncPoll<T> {
  // Check queue first
  if (state.queue.length > 0) {
    const { result } = state.queue.shift()!;
    state.backpressureQueue.shift()?.();
    
    if (result.done) {
      onDone?.();
    }
    
    return { status: "available", result };
  }

  // Check pending error
  if (state.pendingError) {
    const { err } = state.pendingError;
    state.pendingError = null;
    throw err;
  }

  // Check completion
  if (state.completed) {
    onDone?.();
    return { status: "available", result: DONE };
  }

  return { status: "unavailable" };
}

/**
 * Asynchronous pull handler - implements next() logic
 */
export async function asyncPull<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onDone?: () => void
): Promise<IteratorResult<T>> {
  // Sync path: values already queued
  if (state.queue.length > 0) {
    const { result } = state.queue.shift()!;
    state.backpressureQueue.shift()?.();
    
    if (result.done) {
      onDone?.();
    }
    
    return result;
  }

  // Sync path: pending error
  if (state.pendingError) {
    const { err } = state.pendingError;
    state.pendingError = null;
    throw err;
  }

  // Sync path: already completed
  if (state.completed) {
    onDone?.();
    return DONE;
  }

  // Async path: wait for push
  return new Promise((resolve, reject) => state.pulls.push({ resolve, reject }));
}

/**
 * Push a value with backpressure support
 */
export function pushValue<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  value: T,
  onPush?: () => void
): void | Promise<void> {
  if (state.completed) return;

  const result: IteratorResult<T> = { done: false, value };

  // If someone is waiting, resolve immediately
  const pull = state.pulls.shift();
  if (pull) {
    pull.resolve(result);
    onPush?.();
    return;
  }

  // Otherwise queue it
  state.enqueueValue(value);

  // If there's a push handler, call it (no backpressure)
  if (onPush) {
    onPush();
    return;
  }

  // Otherwise, return backpressure promise
  return new Promise<void>((resolve) => state.backpressureQueue.push(resolve));
}

/**
 * Push a completion signal
 */
export function pushComplete<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onPush?: () => void
): void {
  if (state.completed) return;
  state.completed = true;

  // If someone is waiting, resolve immediately
  if (state.pulls.length) {
    state.clear();
    onPush?.();
    return;
  }

  // Otherwise queue it
  state.enqueueCompletion();
  onPush?.();
}

/**
 * Push an error signal
 */
export function pushError<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  err: any,
  onPush?: () => void
): void {
  if (state.completed) return;
  state.completed = true;

  const error = normalizeError(err);

  // If someone is waiting, reject immediately
  const pull = state.pulls.shift();
  if (pull) {
    pull.reject(error);
    state.clear();
    onPush?.();
    return;
  }

  // Otherwise store it
  state.pendingError = { err: error };
  onPush?.();
}


/* ── Shared type guards ─────────────────────────────────────────────────── */

/**
 * Internal type guards shared across the library.
 *
 * Keeping them in one place prevents ng-packagr from emitting duplicate
 * helpers with numbered suffixes in the FESM bundle.
 */

export function isAtomLike(value: unknown): value is Readable<any> {
  return value != null && (value as any).type === "atom";
}

export function isAtom(value: unknown): value is Readable<any> {
  return value !== null && typeof value === "object" && (value as any).type === "atom";
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<any> {
  return value != null && typeof (value as any)[Symbol.asyncIterator] === "function";
}

export function isIterable(value: unknown): value is Iterable<any> {
  return value != null && typeof (value as any)[Symbol.iterator] === "function";
}
