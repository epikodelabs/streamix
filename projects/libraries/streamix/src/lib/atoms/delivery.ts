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

type CompletionBinding = { completed: boolean; unsubscribe?: () => void };

function invokeObserver(callback?: () => void): void {
  try { callback?.(); } catch { /* An observer cannot prevent lifecycle cleanup. */ }
}

class CompletionSlot implements ProducerCompletion {
  constructor(private disposed: boolean) {}
  private binding?: CompletionBinding;
  private completedBeforeDisposal = false;
  private readonly listeners = new Set<() => void>();
  private readonly disposalListeners = new Set<() => void>();

  get completed(): boolean { return this.completedBeforeDisposal || this.binding?.completed === true; }

  onDispose(listener: () => void): () => void {
    if (this.disposed) {
      invokeObserver(listener);
      return () => {};
    }
    this.disposalListeners.add(listener);
    return () => { this.disposalListeners.delete(listener); };
  }

  dispose(): void {
    if (this.disposed) return;
    this.completedBeforeDisposal = this.completed;
    this.disposed = true;
    const previous = this.binding;
    this.binding = undefined;
    this.listeners.clear();
    const observers = [...this.disposalListeners];
    this.disposalListeners.clear();
    this.detach(previous);
    for (const listener of observers) invokeObserver(listener);
  }

  onComplete(listener: () => void): () => void {
    if (this.disposed) return () => {};
    if (this.completed) {
      invokeObserver(listener);
      return () => {};
    }
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  bind(source: ProducerCompletion): void {
    if (this.disposed) return;
    // Install the identity before cleanup or registration can call back into the slot.
    const previous = this.binding;
    const binding: CompletionBinding = { completed: false };
    this.binding = binding;
    this.detach(previous);
    if (this.binding !== binding) return;

    const complete = () => {
      if (this.binding !== binding || binding.completed) return;
      binding.completed = true;
      this.detach(binding);
      for (const listener of [...this.listeners]) {
        if (this.binding !== binding) break;
        if (this.listeners.delete(listener)) invokeObserver(listener);
      }
    };
    const unsubscribe = source.onComplete(complete);
    if (this.binding !== binding || binding.completed) invokeObserver(unsubscribe);
    else {
      binding.unsubscribe = unsubscribe;
      if (source.completed) complete();
    }
  }

  private detach(binding?: CompletionBinding): void {
    const unsubscribe = binding?.unsubscribe;
    if (binding) binding.unsubscribe = undefined;
    invokeObserver(unsubscribe);
  }
}

// Scope registration can observe completion before a source adapter is bound.
// Weak ownership keeps that registration independent of construction order.
const completionSlots = new WeakMap<object, CompletionSlot>();

export function getProducerCompletion(source: unknown): ProducerCompletion | undefined {
  if (source === null || (typeof source !== "object" && typeof source !== "function")) return undefined;
  let slot = completionSlots.get(source);
  if (!slot) {
    slot = new CompletionSlot((source as { disposed?: boolean }).disposed === true);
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
