import { atom, derived, transaction } from '@epikodelabs/streamix';
import { RuntimeGraph } from '../lib/runtime/runtime';
import { DefaultScheduler, getScheduler, RuntimeScheduling, setScheduler, type SchedulableNode, type Scheduler } from '../lib/runtime/scheduling';

describe('runtime transaction cleanup', () => {
  function setup() {
    const scheduling = new RuntimeScheduling();
    const flush = jasmine.createSpy('flush');
    // Targeted flushing is optional for custom schedulers.
    const scheduler: Scheduler = {
      queueFlush() {}, remove() {}, flush, isDirty: false
    };
    scheduling.scheduler = scheduler;
    return { scheduling, flush };
  }

  it('preserves the callback error while running every finalizer and flushing', () => {
    const { scheduling, flush } = setup();
    const callbackError = new Error('callback');
    const finalized: number[] = [];
    expect(() => scheduling.transaction(() => {
      scheduling.finalizeAfterTransaction(() => { finalized.push(1); throw new Error('cleanup'); });
      scheduling.finalizeAfterTransaction(() => { finalized.push(2); });
      throw callbackError;
    })).toThrow(callbackError);
    expect(finalized).toEqual([1, 2]);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(scheduling.transactionDepth).toBe(0);
    expect(scheduling.transactionFinalizers.size).toBe(0);
  });

  it('preserves even undefined thrown by the callback when flushing also fails', () => {
    const { scheduling, flush } = setup();
    flush.and.throwError('flush');
    let caught = false;
    try {
      scheduling.transaction(() => { throw undefined; });
    } catch (error) {
      caught = true;
      expect(error).toBeUndefined();
    }
    expect(caught).toBe(true);
    expect(scheduling.transactionDepth).toBe(0);
  });

  it('reports the first cleanup error when the callback succeeds', () => {
    const { scheduling, flush } = setup();
    const cleanupError = new Error('cleanup');
    flush.and.throwError('flush');
    expect(() => scheduling.transaction(() => {
      scheduling.finalizeAfterTransaction(() => { throw cleanupError; });
    })).toThrow(cleanupError);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('preserves nested callback errors through failing outer finalizers', () => {
    const { scheduling, flush } = setup();
    const callbackError = new Error('nested');
    expect(() => scheduling.transaction(() => {
      scheduling.finalizeAfterTransaction(() => { throw new Error('cleanup'); });
      scheduling.transaction(() => { throw callbackError; });
    })).toThrow(callbackError);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe('runtime queue and graph updates', () => {
  it('preserves flush order when a removed node is queued again', () => {
    const scheduler = new DefaultScheduler();
    const order: string[] = [];
    const first = { depth: 1, queued: false, flush: () => order.push('first') };
    const second = { depth: 1, queued: false, flush: () => order.push('second') };

    scheduler.queueFlush(first);
    scheduler.queueFlush(second);
    scheduler.remove(first);
    scheduler.queueFlush(first);
    scheduler.flush();

    expect(order).toEqual(['second', 'first']);
    expect(scheduler.pending).toBe(0);
  });

  it('rejects a cycle among several new dependencies without applying any edges', () => {
    const graph = new RuntimeGraph();
    const source = {};
    const derived = {};
    const independent = {};
    graph.replace(derived, [source]);

    expect(() => graph.replace(source, [independent, derived])).toThrowError(/cyclic reactive dependency/);
    expect(graph.dependents(independent).size).toBe(0);
    expect(graph.dependents(source).has(derived)).toBeTrue();
  });
});

describe('scheduler reentrancy and replacement', () => {
  it('retains a self-requeue during a reentrant targeted flush', async () => {
    const scheduler = new DefaultScheduler();
    const order: string[] = [];
    const node: SchedulableNode = {
      depth: 1, queued: false,
      flush() {
        order.push('node');
        if (order.length !== 1) return;
        node.flushing = true;
        try {
          scheduler.queueFlush(node);
          scheduler.flush();
        } finally {
          node.flushing = false;
        }
      },
    };
    scheduler.queueFlush(node);
    scheduler.queueFlush({ depth: 0, queued: false, flush: () => { order.push('other'); } });
    scheduler.flushImmediately(node);

    await Promise.resolve();
    expect(order).toEqual(['node', 'other', 'node']);
    expect(node.queued).toBeFalse();
    expect(scheduler.pending).toBe(0);
  });

  it('rejects a replacement mid-transaction without stranding derived subscribers', () => {
    const previous = getScheduler();
    const pending = new Set<SchedulableNode>();
    const manual: Scheduler = {
      get isDirty() { return pending.size > 0; },
      queueFlush(node) { node.queued = true; pending.add(node); },
      remove(node) { pending.delete(node); node.queued = false; },
      flush() {
        for (const node of pending) {
          this.remove(node);
          node.flush();
        }
      },
    };
    const replacement = new DefaultScheduler();
    setScheduler(manual);
    const source = atom(1);
    const doubled = derived(() => source.value * 2);
    const values: number[] = [];
    const unsubscribe = doubled.subscribe(value => { values.push(value); });
    try {
      transaction(() => {
        source.set(2);
        expect(() => setScheduler(replacement)).toThrowError(/Cannot replace the scheduler/);
        expect(getScheduler()).toBe(manual);
      });
      expect(pending.size).toBe(0);
      setScheduler(replacement);
      source.set(3);
      expect(values).toEqual([2, 4, 6]);
    } finally {
      unsubscribe();
      doubled.dispose();
      source.dispose();
      getScheduler().flush();
      setScheduler(previous);
    }
  });

  it('observes a rejected async callback before reporting the synchronous TypeError', async () => {
    const scheduling = new RuntimeScheduling();
    const callback = async () => { throw new Error('async transaction failed'); };
    expect(() => scheduling.transaction(callback as () => never))
      .toThrowError(TypeError, 'transaction() callback must be synchronous');
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(scheduling.transactionDepth).toBe(0);
  });
});
