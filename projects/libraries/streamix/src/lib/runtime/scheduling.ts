/** Runtime-owned scheduler and synchronous transaction coordinator. */
export interface SchedulableNode {
  depth: number;
  queued: boolean;
  flushing?: boolean;
  flush(): void;
}

export interface Scheduler {
  queueFlush(node: SchedulableNode): void;
  flush(): void;
  remove(node: SchedulableNode): void;
  /** Optional targeted flush hook; the runtime currently uses flush(). */
  flushImmediately?(node: SchedulableNode): void;
  get isDirty(): boolean;
  /** Diagnostics: number of nodes with queued work. Optional for custom schedulers. */
  readonly pending?: number;
  /** Diagnostics: true while flushing is paused. Optional for custom schedulers. */
  readonly isPaused?: boolean;
}

interface QueueEntry { node: SchedulableNode | undefined; readonly depth: number; readonly sequence: number; }

export class DefaultScheduler implements Scheduler {
  constructor(private readonly transactionActive: () => boolean = isTransactionActive) {}
  private isBatchScheduled = false;
  private isFlushing = false;
  private queuedCount = 0;

  // Immutable priorities and entry identity prevent removed/requeued work from
  // changing the ordering of entries already in the heap.
  private heap: QueueEntry[] = [];
  private heapSeq = 0;
  private readonly queuedEntries = new WeakMap<SchedulableNode, QueueEntry>();

  private heapCompare(a: QueueEntry, b: QueueEntry): number {
    return a.depth - b.depth || a.sequence - b.sequence;
  }

  private siftUp(i: number): void {
    const node = this.heap[i];
    while (i > 0) {
      const parentIdx = (i - 1) >>> 1;
      const parent = this.heap[parentIdx];
      if (this.heapCompare(node, parent) >= 0) break;
      this.heap[i] = parent;
      i = parentIdx;
    }
    this.heap[i] = node;
  }

  private siftDown(i: number): void {
    const node = this.heap[i];
    const len = this.heap.length;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= len) break;
      const right = left + 1;
      const smallest = right < len && this.heapCompare(this.heap[right], this.heap[left]) < 0 ? right : left;
      if (this.heapCompare(this.heap[smallest], node) >= 0) break;
      this.heap[i] = this.heap[smallest];
      i = smallest;
    }
    this.heap[i] = node;
  }

  private heapPush(node: SchedulableNode): void {
    const entry = { node, depth: node.depth, sequence: this.heapSeq++ };
    this.queuedEntries.set(node, entry);
    this.heap.push(entry);
    this.siftUp(this.heap.length - 1);
  }

  private heapPop(): QueueEntry | undefined {
    const last = this.heap.pop();
    if (last === undefined) return undefined;
    if (this.heap.length === 0) return last;
    const result = this.heap[0];
    this.heap[0] = last;
    this.siftDown(0);
    return result;
  }

  flush(): void {
    if (this.isFlushing || this.transactionActive()) return;
    this.isFlushing = true;

    try {
      let entry = this.heapPop();
      while (entry !== undefined) {
        const node = entry.node;
        if (node && this.queuedEntries.get(node) === entry && node.queued && !node.flushing) {
          this.queuedEntries.delete(node);
          node.queued = false;
          this.queuedCount--;
          try {
            node.flush();
          } catch (error) {
            // A user formula must not strand later queued atoms with their
            // `queued` flag set. Report the failure and continue draining.
            console.error("streamix scheduler flush failed.", error);
          }
        }
        entry = this.heapPop();
      }
    } finally {
      this.isFlushing = false;
      this.isBatchScheduled = false;
      this.heap.length = 0;
    }
  }

  flushImmediately(node: SchedulableNode): void {
    // Preserve transactional atomicity: a targeted flush inside a transaction
    // must wait for commit like every other queued node.
    if (this.isFlushing || this.transactionActive()) {
      this.queueFlush(node);
      return;
    }

    if (!node.queued || node.flushing) return;
    const entry = this.queuedEntries.get(node);
    if (entry) entry.node = undefined;
    this.queuedEntries.delete(node);
    node.queued = false;
    this.queuedCount--;
    this.isFlushing = true;
    try {
      node.flush();
    } catch (error) {
      // Match flush(): a failing node must not leave the scheduler stuck in
      // its flushing state.
      console.error("streamix scheduler flush failed.", error);
    } finally {
      this.isFlushing = false;
    }
  }

  queueFlush(node: SchedulableNode): void {
    if (node.queued) return;
    node.queued = true;
    this.queuedCount++;
    this.heapPush(node);
    if (this.isBatchScheduled) return;

    this.isBatchScheduled = true;
    queueMicrotask(() => {
      if (!this.isFlushing) this.flush();
    });
  }

  remove(node: SchedulableNode): void {
    if (!node.queued) return;
    const entry = this.queuedEntries.get(node);
    if (entry) entry.node = undefined;
    this.queuedEntries.delete(node);
    node.queued = false;
    this.queuedCount = Math.max(0, this.queuedCount - 1);
  }

  get isDirty(): boolean { return this.queuedCount > 0; }
  get pending(): number { return this.queuedCount; }
}

export class RuntimeScheduling {
  scheduler: Scheduler = new DefaultScheduler(() => this.isTransactionActive());
  transactionDepth = 0;
  readonly transactionFinalizers = new Set<() => void>();

  isTransactionActive(): boolean { return this.transactionDepth > 0; }
  finalizeAfterTransaction(callback: () => void): void { this.transactionFinalizers.add(callback); }

  transaction<T>(fn: () => T extends PromiseLike<any> ? never : T): T {
    this.transactionDepth++;
    let callbackFailed = false;
    try {
      const result = fn() as T;
      if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as any).then === "function") {
        // The callback has already run. Observe its rejection before reporting
        // the synchronous contract violation to the caller.
        void Promise.resolve(result).catch(() => {});
        throw new TypeError("transaction() callback must be synchronous");
      }
      return result;
    } catch (error) {
      callbackFailed = true;
      throw error;
    } finally {
      this.transactionDepth--;
      if (this.transactionDepth === 0) {
        const finalizers = Array.from(this.transactionFinalizers);
        this.transactionFinalizers.clear();
        // A failing finalizer must not prevent other atoms from releasing
        // transaction-local state, or strand dirty nodes in the scheduler.
        let firstError: unknown;
        let failed = false;
        for (const finalize of finalizers) {
          try {
            finalize();
          } catch (error) {
            if (!failed) { firstError = error; failed = true; }
          }
        }
        try {
          this.scheduler.flush();
        } catch (error) {
          if (!failed) { firstError = error; failed = true; }
        }
        // Cleanup must not mask the callback's original error, even undefined.
        if (failed && !callbackFailed) throw firstError;
      }
    }
  }
}

/** Single runtime-owned scheduling state. */
export const runtimeScheduling = new RuntimeScheduling();
/** Replace the propagation scheduler between transactions, after queued work has drained. */
export function setScheduler(scheduler: Scheduler): void {
  const current = runtimeScheduling.scheduler;
  if (current === scheduler) return;
  if (runtimeScheduling.isTransactionActive() || current.isDirty) {
    throw new Error("Cannot replace the scheduler during a transaction or while work is queued");
  }
  runtimeScheduling.scheduler = scheduler;
}
export function getScheduler(): Scheduler { return runtimeScheduling.scheduler; }

export function isTransactionActive(): boolean { return runtimeScheduling.isTransactionActive(); }
export function finalizeAfterTransaction(callback: () => void): void { runtimeScheduling.finalizeAfterTransaction(callback); }
/**
 * Batches synchronous atom writes into one commit.
 *
 * Transaction notifications are state-based: when the committed value equals
 * the last notified value, subscribers are not called. This covers setting an
 * equal primitive, writing the same object reference again, and a
 * change-then-restore sequence inside one transaction. Direct writes outside
 * a transaction are event-based and do notify subscribers even for an equal
 * value. Derived atoms keep their own equality gate in both cases.
 */
export function transaction<T>(fn: () => T extends PromiseLike<any> ? never : T): T { return runtimeScheduling.transaction(fn); }

