/** Internal marker used by sequence-backed atoms whose iteration keeps only the latest pending value. */
export const ANALOG_DELIVERY = Symbol("streamix.delivery.analog");

/** Opts an operator pipeline into backpressure from its async iterators. */
export const BOUNDED_ITERATION = Symbol("streamix.delivery.boundedIteration");

const iteratorBacklogs = new WeakMap<object, Set<Promise<void>>>();

/** Tracks backlogs for async iterators on an opted-in pipeline. */
export function enableBoundedIteration(atom: object): void {
  iteratorBacklogs.set(atom, new Set());
}

/** Registers an iterator backlog and returns its release callback. */
export function blockOnIteratorDrain(atom: object): (() => void) | undefined {
  const backlogs = iteratorBacklogs.get(atom);
  if (!backlogs) return undefined;
  const drained = Promise.withResolvers<void>();
  backlogs.add(drained.promise);
  return () => {
    backlogs.delete(drained.promise);
    drained.resolve();
  };
}

/** Returns a wait only while an opted-in iterator has buffered output. */
export function waitForIteratorDrain(atom: object): Promise<void[]> | undefined {
  const backlogs = iteratorBacklogs.get(atom);
  return backlogs?.size ? Promise.all(backlogs) : undefined;
}

/** Internal producer completion channel, independent of atom disposal. */
export interface ProducerCompletion {
  readonly completed: boolean;
  onComplete(listener: () => void): () => void;
  onDispose?(listener: () => void): () => void;
}

class CompletionSlot implements ProducerCompletion {
  constructor(private readonly atom: object) {}
  private source?: ProducerCompletion;
  private unsubscribe?: () => void;
  private readonly listeners = new Set<() => void>();
  private readonly disposalListeners = new Set<() => void>();

  get completed(): boolean { return this.source?.completed ?? false; }

  onDispose(listener: () => void): () => void {
    const hooks = (this.atom as { _onDispose?: Set<() => void> })._onDispose;
    hooks?.add(listener);
    this.disposalListeners.add(listener);
    return () => {
      hooks?.delete(listener);
      this.disposalListeners.delete(listener);
    };
  }

  dispose(): void {
    const hooks = (this.atom as { _onDispose?: Set<() => void> })._onDispose;
    for (const listener of [...this.disposalListeners]) {
      hooks?.delete(listener);
      try { listener(); } catch { /* Disposal observers cannot interrupt teardown. */ }
    }
    this.disposalListeners.clear();
  }

  onComplete(listener: () => void): () => void {
    if (this.completed) { try { listener(); } catch {} }
    else this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  bind(source: ProducerCompletion): void {
    this.unsubscribe?.();
    this.source = source;
    this.unsubscribe = source.onComplete(() => {
      for (const listener of [...this.listeners]) {
        try { listener(); } catch { /* Completion observers cannot strand cleanup. */ }
      }
      this.listeners.clear();
    });
  }
}

// Scope registration can observe completion before a source adapter is bound.
// Weak ownership keeps that registration independent of construction order.
const completionSlots = new WeakMap<object, CompletionSlot>();

export function getProducerCompletion(source: unknown): ProducerCompletion | undefined {
  if (source === null || (typeof source !== "object" && typeof source !== "function")) return undefined;
  let slot = completionSlots.get(source);
  if (!slot) {
    slot = new CompletionSlot(source);
    completionSlots.set(source, slot);
  }
  return slot;
}

/** Tell delivery consumers the atom has stopped before awaiting producer cleanup. */
export function notifyProducerDisposal(atom: object): void {
  completionSlots.get(atom)?.dispose();
}

export function bindProducerCompletion(atom: object, source: ProducerCompletion): void {
  getProducerCompletion(atom);
  completionSlots.get(atom)!.bind(source);
}

export function forwardProducerCompletion(view: object, source: object): void {
  getProducerCompletion(source);
  completionSlots.set(view, completionSlots.get(source)!);
}
