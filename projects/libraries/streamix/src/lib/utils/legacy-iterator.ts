import { DONE } from "../atoms";
import { normalizeError } from "../atoms/atom";
import type { SyncPoll } from "./source-protocol";

/**
 * Compatibility state shared by the legacy `fromPush` iterator adapters.
 *
 * The push-channel migration removed these helpers from `helpers.ts`; they are
 * retained here so the `fromPush` / `pushable` surface exported by this package
 * keeps working while `main` remains on the 3.0.12 API.
 */
export interface QueueItem<T> {
  result: IteratorResult<T>;
}

/** Pending error state. */
export interface PendingError {
  err: any;
}

/** Core pull/push coordination for the legacy async iterator adapters. */
export class AsyncIteratorState<T> {
  readonly queue: QueueItem<T>[] = [];
  readonly backpressureQueue: Array<() => void> = [];
  readonly pulls: Array<{ resolve(result: IteratorResult<T>): void; reject(error: unknown): void }> = [];
  pendingError: PendingError | null = null;
  completed = false;

  hasBufferedValues(): boolean {
    return this.queue.length > 0 || this.pendingError != null || this.completed;
  }

  clear(): void {
    for (const pull of this.pulls.splice(0)) pull.resolve(DONE);
    for (const resolve of this.backpressureQueue) resolve();
    this.backpressureQueue.length = 0;
  }

  markCompleted(): void {
    this.completed = true;
    this.pendingError = null;
    this.queue.length = 0;
    this.clear();
  }

  enqueueValue(value: T): void {
    this.queue.push({ result: { done: false, value } });
  }

  enqueueCompletion(): void {
    this.queue.push({ result: DONE });
  }
}

/** Synchronous poll over legacy iterator state. */
export function syncPull<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onDone?: () => void
): SyncPoll<T> {
  if (state.queue.length > 0) {
    const { result } = state.queue.shift()!;
    state.backpressureQueue.shift()?.();
    if (result.done) onDone?.();
    return { status: "available", result };
  }

  if (state.pendingError) {
    const { err } = state.pendingError;
    state.pendingError = null;
    throw err;
  }

  if (state.completed) {
    onDone?.();
    return { status: "available", result: DONE };
  }

  return { status: "unavailable" };
}

/** Asynchronous pull handler for legacy iterator state. */
export async function asyncPull<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onDone?: () => void
): Promise<IteratorResult<T>> {
  if (state.queue.length > 0) {
    const { result } = state.queue.shift()!;
    state.backpressureQueue.shift()?.();
    if (result.done) onDone?.();
    return result;
  }

  if (state.pendingError) {
    const { err } = state.pendingError;
    state.pendingError = null;
    throw err;
  }

  if (state.completed) {
    onDone?.();
    return DONE;
  }

  return new Promise((resolve, reject) => state.pulls.push({ resolve, reject }));
}

/** Push a value with legacy backpressure support. */
export function pushValue<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  value: T,
  onPush?: () => void
): void | Promise<void> {
  if (state.completed) return;

  const result: IteratorResult<T> = { done: false, value };
  const pull = state.pulls.shift();
  if (pull) {
    pull.resolve(result);
    onPush?.();
    return;
  }

  state.enqueueValue(value);
  if (onPush) {
    onPush();
    return;
  }

  return new Promise<void>(resolve => state.backpressureQueue.push(resolve));
}

/** Push a completion signal. */
export function pushComplete<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  onPush?: () => void
): void {
  if (state.completed) return;
  state.completed = true;
  if (state.pulls.length) {
    state.clear();
    onPush?.();
    return;
  }
  state.enqueueCompletion();
  onPush?.();
}

/** Push an error signal. */
export function pushError<T>(
  state: AsyncIteratorState<T>,
  _iterator: any,
  err: any,
  onPush?: () => void
): void {
  if (state.completed) return;
  state.completed = true;

  const error = normalizeError(err);
  const pull = state.pulls.shift();
  if (pull) {
    pull.reject(error);
    state.clear();
    onPush?.();
    return;
  }

  state.pendingError = { err: error };
  onPush?.();
}
