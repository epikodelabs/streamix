import { DONE, NEXT } from "../atoms/operator";
import { normalizeError } from "../atoms/atom";
import { createSourceReadiness } from "../utils/source-protocol";
import type { SyncPoll } from "../utils/source-protocol";


// Ring storage is colocated with its only production consumer.
export type CyclicBufferOverflow = "block" | "drop-oldest" | "drop-newest" | "error" | "replace-latest" | "grow";

export interface CyclicBuffer<T> extends AsyncIterable<T> {
  /** Resolves on admission or drop. The error policy rejects on overflow. */
  push(value: T): Promise<void>;
  /** Attempts immediate admission. The error policy throws on overflow. */
  tryPush(value: T): boolean;
  /** Removes the next value synchronously, admitting a blocked producer if possible. */
  tryShift(): IteratorYieldResult<T> | undefined;
  /** Copies the admitted values in delivery order without removing them. */
  snapshot(): T[];
  /** Stops admission of new pushes and drains values and previously blocked producers. */
  complete(): void;
  /** Discards pending values and pushes. An error rejects waiting readers. */
  abort(error?: Error): void;
  /** Rejects waiting readers and discards blocked pushes, retaining admitted values. */
  close(): void;
  get length(): number;
}

type Reader<T> = {
  resolve(result: IteratorResult<T>): void;
  reject(error: Error): void;
};
type Producer<T> = {
  value: T;
  resolve(): void;
  next?: Producer<T>;
};

export function cyclicBuffer<T>(
  capacity: number,
  mode: "discrete" | "analog" | { overflow?: CyclicBufferOverflow } = "discrete",
): CyclicBuffer<T> {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError("Buffer capacity must be a positive safe integer");
  }
  const overflow = typeof mode === "string" ? "block" : mode.overflow ?? "block";
  let slots = capacity;
  let values: (T | undefined)[] = [];
  let readIndex = 0;
  let writeIndex = 0;
  let size = 0;
  const readers = new Set<Reader<T>>();
  let producerHead: Producer<T> | undefined;
  let producerTail: Producer<T> | undefined;
  let state: "open" | "complete" | "closed" | "aborted" = "open";
  let failure: Error | undefined;

  function write(value: T): void {
    values[writeIndex] = value;
    writeIndex = (writeIndex + 1) % slots;
    size++;
  }

  function read(): T {
    const value = values[readIndex]!;
    values[readIndex] = undefined;
    readIndex = (readIndex + 1) % slots;
    size--;
    const producer = producerHead;
    if (producer) {
      producerHead = producer.next;
      if (!producerHead) producerTail = undefined;
      write(producer.value);
      producer.resolve();
    }
    return value;
  }

  // Growable rings double instead of blocking. Linearizing keeps delivery
  // order and avoids retaining consumed slots.
  function grow(): void {
    const nextSlots = slots * 2;
    const nextValues: (T | undefined)[] = new Array(nextSlots);
    for (let index = 0; index < size; index++) {
      nextValues[index] = values[(readIndex + index) % slots];
    }
    values = nextValues;
    readIndex = 0;
    writeIndex = size;
    slots = nextSlots;
  }

  function discardProducers(): void {
    let producer = producerHead;
    producerHead = producerTail = undefined;
    while (producer) {
      producer.resolve();
      producer = producer.next;
    }
  }

  function notify(): void {
    for (const reader of readers) {
      if (size) reader.resolve(NEXT(read()));
      else if (state !== "open") reader.resolve(DONE);
      else break;
    }
  }

  function tryPush(value: T): boolean {
    if (state !== "open") return false;
    if (size === slots) {
      // Analog delivery is conflation: keep the newest value rather than
      // overwriting the oldest retained slot with it.
      if (mode === "analog") {
        values[(writeIndex === 0 ? slots : writeIndex) - 1] = value;
        return true;
      }
      switch (overflow) {
        case "block":
        case "drop-newest":
          return false;
        case "error":
          throw new Error("Buffer capacity exceeded");
        case "replace-latest":
          values[(writeIndex === 0 ? slots : writeIndex) - 1] = value;
          return true;
        case "drop-oldest":
          read();
          break;
        case "grow":
          grow();
          break;
      }
    }
    write(value);
    notify();
    return true;
  }

  function tryShift(): IteratorYieldResult<T> | undefined {
    if (!size) return undefined;
    const result = NEXT(read());
    if (state === "complete") notify();
    return result;
  }

  return {
    async push(value) {
      if (tryPush(value) || state !== "open" || overflow !== "block") return;
      await new Promise<void>(resolve => {
        const producer: Producer<T> = { value, resolve };
        if (producerTail) producerTail.next = producer;
        else producerHead = producer;
        producerTail = producer;
      });
    },

    tryPush,
    tryShift,

    snapshot() {
      const admitted: T[] = [];
      for (let index = 0; index < size; index++) {
        admitted.push(values[(readIndex + index) % slots]!);
      }
      return admitted;
    },

    complete() {
      if (state !== "open") return;
      state = "complete";
      notify();
    },

    close() {
      if (state === "closed" || state === "aborted") return;
      state = "closed";
      discardProducers();
      const error = new Error("Buffer closed");
      for (const reader of readers) reader.reject(error);
    },

    abort(error) {
      if (state === "aborted") return;
      state = "aborted";
      failure = error;
      values = [];
      size = 0;
      discardProducers();
      for (const reader of readers) {
        if (error) reader.reject(error);
        else reader.resolve(DONE);
      }
    },

    get length() { return size; },

    [Symbol.asyncIterator](): AsyncIterator<T> {
      let returned = false;
      const pending = new Set<Reader<T>>();
      return {
        async next() {
          if (returned) return DONE;
          const result = tryShift();
          if (result) return result;
          if (failure) throw failure;
          if (state !== "open") return DONE;
          return new Promise<IteratorResult<T>>((resolve, reject) => {
            const reader: Reader<T> = {
              resolve: result => { pending.delete(reader); readers.delete(reader); resolve(result); },
              reject: error => { pending.delete(reader); readers.delete(reader); reject(error); },
            };
            pending.add(reader);
            readers.add(reader);
          });
        },
        async return() {
          returned = true;
          for (const reader of pending) reader.resolve(DONE);
          return DONE;
        },
      };
    },
  };
}

type Entry<T> = IteratorResult<T>;
type Pull<T> = {
  resolve(result: IteratorResult<T>): void;
  reject(error: unknown): void;
};

export interface PushChannelOptions {
  /**
   * Keep at most one buffered value; a later push replaces it. A pending pull
   * always receives the pushed value immediately.
   */
  conflate?: boolean;
  /**
   * Buffered capacity. Omit for an unbounded channel (`grow` ring). A finite
   * capacity defaults to the `block` overflow policy.
   */
  capacity?: number;
  /** Overflow policy for a finite capacity; ignored when unbounded. */
  overflow?: CyclicBufferOverflow;
  /**
   * Replay the terminal failure to every later pull and discard buffered
   * values, instead of delivering an error once after the buffered prefix.
   */
  replayFailure?: boolean;
  /** Called when a pull starts waiting, so a push-driven owner can refill. */
  onDemand?: () => void;
  /** @internal Reject all currently waiting pulls on producer failure. */
  rejectPendingOnFailure?: boolean;
}

/**
 * Push-to-pull channel shared by internal adapters.
 *
 * Storage is a `cyclicBuffer` ring: unbounded channels use the `grow` overflow
 * policy, conflation uses a one-slot analog ring. Entries keep their
 * `IteratorResult` identity so `snapshotBufferedValues()` can mark exactly the
 * values a consumer already holds, even if newer values arrive later.
 *
 * `push()` delivers to a waiting pull synchronously, otherwise buffers in FIFO
 * order (awaiting for room under the `block` policy). `complete()` is producer
 * completion: it resolves waiting pulls and lets a later consumer drain
 * buffered values first. `return()` is consumer cancellation: it discards
 * buffered values. `fail()` rejects the oldest waiting pull and completes the
 * rest, or stores the error for after the buffered values drain;
 * `replayFailure` switches to the callback source contract of discarding the buffer
 * and rethrowing the failure for every later pull.
 */
export function pushChannel<T>(options?: PushChannelOptions): PushChannel<T> {
  if (options !== undefined && (options === null || typeof options !== 'object' || 'register' in options)) {
    throw new TypeError('pushChannel() accepts channel options only');
  }
  const conflate = options?.conflate ?? false;
  const unbounded = !conflate && options?.capacity === undefined;
  const overflow: CyclicBufferOverflow = conflate
    ? "replace-latest"
    : unbounded ? "grow" : options?.overflow ?? "block";
  const capacity = conflate ? 1 : options?.capacity ?? Infinity;
  const replayFailure = options?.replayFailure ?? false;
  const buffer = conflate
    ? cyclicBuffer<Entry<T>>(1, "analog")
    : cyclicBuffer<Entry<T>>(options?.capacity ?? 16, { overflow });
  const pulls: Pull<T>[] = [];
  const roomWaiters: Array<() => void> = [];
  const readiness = createSourceReadiness();
  let completed = false;
  let pendingError: { err: unknown } | null = null;
  let terminalError: { err: unknown } | undefined;

  // Non-blocking overflow policies never stall `push()`: a value is either
  // dropped/replaced or rejected by the error policy immediately. Only the
  // `block` policy makes a full buffer a waiting condition.
  const hasRoom = () => completed || overflow !== "block" || buffer.length < capacity;

  const releaseRoom = () => {
    while (roomWaiters.length > 0 && hasRoom()) roomWaiters.shift()!();
  };

  const settlePullsDone = () => {
    for (const pull of pulls.splice(0)) pull.resolve(DONE);
  };

  const take = (): Entry<T> | undefined => {
    const entry = buffer.tryShift()?.value;
    if (entry) {
      releaseRoom();
    }
    return entry;
  };

  const pushValue = (value: T): void | Promise<void> => {
    if (completed) return;
    const result: IteratorYieldResult<T> = { done: false, value };
    const pull = pulls.shift();
    if (pull) {
      pull.resolve(result);
      readiness.notify();
      return;
    }
    if (buffer.tryPush(result)) {
      readiness.notify();
      return;
    }
    if (overflow !== "block") return;
    return buffer.push(result).then(() => { readiness.notify(); });
  };

  const fail = (error: unknown): void => {
    if (completed) return;
    completed = true;
    const err = normalizeError(error);
    if (replayFailure) {
      terminalError = { err };
      for (const pull of pulls.splice(0)) pull.reject(err);
      buffer.abort(err);
    } else {
      const pull = pulls.shift();
      if (pull) {
        pull.reject(err);
        if (options?.rejectPendingOnFailure) {
          for (const waiting of pulls.splice(0)) waiting.reject(err);
        } else settlePullsDone();
      } else {
        pendingError = { err };
      }
      // Stop admission but keep admitted values drainable before the failure.
      buffer.complete();
    }
    releaseRoom();
    readiness.notify();
  };

  const next = async (): Promise<IteratorResult<T>> => {
    const entry = take();
    if (entry) return entry;
    if (terminalError) throw terminalError.err;
    if (pendingError) {
      const { err } = pendingError;
      pendingError = null;
      throw err;
    }
    if (completed) return DONE;
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      pulls.push({ resolve, reject });
      try { options?.onDemand?.(); }
      catch (error) { fail(error); }
    });
  };

  const returnSelf = async (): Promise<IteratorResult<T>> => {
    completed = true;
    pendingError = null;
    terminalError = undefined;
    settlePullsDone();
    buffer.abort();
    releaseRoom();
    readiness.notify();
    return DONE;
  };

  const throwSelf = async (error?: unknown): Promise<IteratorResult<T>> => {
    const err = normalizeError(error);
    completed = true;
    pendingError = null;
    terminalError = undefined;
    for (const pull of pulls.splice(0)) pull.reject(err);
    buffer.abort(err);
    releaseRoom();
    readiness.notify();
    throw err;
  };

  const pollSync = (): SyncPoll<T> => {
    const entry = take();
    if (entry) return { status: "available", result: entry };
    if (terminalError) throw terminalError.err;
    if (pendingError) {
      const { err } = pendingError;
      pendingError = null;
      throw err;
    }
    if (completed) return { status: "available", result: DONE };
    return { status: "unavailable" };
  };

  return {
    [Symbol.asyncIterator]() { return this; },
    next,
    return: returnSelf,
    throw: throwSelf,
    pollSync,
    hasBufferedEvents: () => buffer.length > 0 || pendingError != null || terminalError != null,
    snapshotBufferedValues: () =>
      new WeakSet(buffer.snapshot() as IteratorYieldResult<T>[]),
    isTerminal: () => completed,
    onReady: readiness.onReady,
    push: pushValue,
    waitForSpace(): Promise<void> {
      if (hasRoom()) return Promise.resolve();
      return new Promise(resolve => roomWaiters.push(resolve));
    },
    hasPendingPull: () => pulls.length > 0,
    complete: () => {
      if (completed) return;
      completed = true;
      settlePullsDone();
      buffer.complete();
      releaseRoom();
      readiness.notify();
    },
    fail,
    get disposed() { return completed; },
    get length() { return buffer.length; },
  };
}

/**
 * A push-to-pull channel with the full internal source protocol.
 *
 * This primitive backs raw channels and connected sources; keep facades thin so queue,
 * terminal, and identity semantics live in one place.
 */
export interface PushChannel<T> extends AsyncIterableIterator<T> {
  next(): Promise<IteratorResult<T>>;
  return(value?: unknown): Promise<IteratorResult<T>>;
  throw(error?: unknown): Promise<IteratorResult<T>>;
  pollSync(): SyncPoll<T>;
  hasBufferedEvents(): boolean;
  snapshotBufferedValues(): WeakSet<IteratorYieldResult<T>>;
  isTerminal(): boolean;
  onReady(listener: () => void): () => void;
  push(value: T): void | Promise<void>;
  /** Resolves when a bounded channel has room (or has completed). */
  waitForSpace(): Promise<void>;
  /** Whether a pull is currently waiting; used by pull-mode pumps. */
  hasPendingPull(): boolean;
  complete(): void;
  fail(error: unknown): void;
  readonly disposed: boolean;
  readonly length: number;
}
