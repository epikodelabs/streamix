import { atom } from '@epikodelabs/streamix';
import { setRuntimeInstrumentationEnabled } from '@epikodelabs/streamix/introspection';
import { DeliveryBudget } from '../lib/atoms/delivery-budget';
import { internalRuntime } from '../lib/runtime/runtime';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('DeliveryBudget', () => {
  it('preserves every value with the default discrete policy', () => {
    const budget = new DeliveryBudget<number>();
    for (let value = 0; value < 100; value++) expect(budget.enqueue(value)).toBeTrue();
    expect(budget.pending).toBe(100);
    expect(budget.dequeue()).toBe(0);
    expect(budget.stats).toEqual(jasmine.objectContaining({
      delivery: 'discrete', capacity: Infinity, overflow: 'grow', pending: 99, delivered: 1, dropped: 0, rejected: 0,
    }));
  });

  it('rejects discrete overflow instead of dropping values', () => {
    const budget = new DeliveryBudget<number>({ delivery: 'discrete', capacity: 2 });
    expect(budget.enqueue(1)).toBeTrue();
    expect(budget.enqueue(2)).toBeTrue();
    expect(() => budget.enqueue(3)).toThrowError(/capacity/i);
    expect(budget.stats).toEqual(jasmine.objectContaining({ pending: 2, dropped: 0, rejected: 1 }));
    expect(() => new DeliveryBudget<number>({ delivery: 'discrete', capacity: 2, overflow: 'drop-oldest' }))
      .toThrowError(TypeError);
  });

  it('applies bounded ordered overflow deterministically', () => {
    const oldest = new DeliveryBudget<number>({ delivery: 'ordered', capacity: 2, overflow: 'drop-oldest' });
    oldest.enqueue(1); oldest.enqueue(2); oldest.enqueue(3);
    expect([oldest.dequeue(), oldest.dequeue()]).toEqual([2, 3]);
    expect(oldest.stats).toEqual(jasmine.objectContaining({ dropped: 1, delivered: 2 }));

    const newest = new DeliveryBudget<number>({ delivery: 'ordered', capacity: 2, overflow: 'drop-newest' });
    newest.enqueue(1); newest.enqueue(2); newest.enqueue(3);
    expect([newest.dequeue(), newest.dequeue()]).toEqual([1, 2]);
    expect(newest.stats.dropped).toBe(1);

    const strict = new DeliveryBudget<number>({ delivery: 'ordered', capacity: 1, overflow: 'error' });
    strict.enqueue(1);
    expect(() => strict.enqueue(2)).toThrowError(/capacity/i);
    expect(strict.stats.rejected).toBe(1);
  });

  it('coalesces analog delivery and drops the replaced value', () => {
    const budget = new DeliveryBudget<number>({ delivery: 'analog' });
    budget.enqueue(1);
    budget.enqueue(2);
    expect(budget.pending).toBe(1);
    expect(budget.dequeue()).toBe(2);
    expect(budget.stats).toEqual(jasmine.objectContaining({ delivery: 'analog', capacity: 1, dropped: 1 }));
  });

  it('keeps no backlog for a pull consumer', () => {
    const budget = new DeliveryBudget<number>({ delivery: 'pull' });
    expect(budget.enqueue(1)).toBeFalse();
    expect(budget.pending).toBe(0);
    expect(budget.dequeue()).toBeUndefined();
    expect(budget.stats.dropped).toBe(1);
  });

  it('validates classes and policies', () => {
    expect(() => new DeliveryBudget({ delivery: 'latest' as never })).toThrowError(TypeError);
    expect(() => new DeliveryBudget({ delivery: 'ordered', capacity: 0 })).toThrowError(RangeError);
    expect(() => new DeliveryBudget({ delivery: 'ordered', overflow: 'grow' })).toThrowError(TypeError);
    expect(() => new DeliveryBudget(null as never)).toThrowError(TypeError);
  });
});

describe('per-consumer subscriber budgets', () => {
  let release!: () => void;

  function gate(): Promise<void> {
    return new Promise<void>(resolve => { release = resolve; });
  }

  it('bounds a slow async subscriber without losing the newest ordered values', async () => {
    const source = atom(0);
    const seen: number[] = [];
    let first = true;
    const stop = source.subscribe(async value => {
      seen.push(value);
      if (first) { first = false; await gate(); }
    }, { delivery: 'ordered', capacity: 2, overflow: 'drop-oldest' });

    source.set(1);
    source.set(2);
    source.set(3);
    source.set(4);

    expect(seen).toEqual([0]);
    release();
    for (let index = 0; index < 20 && seen.length < 3; index++) await tick();

    expect(seen).toEqual([0, 3, 4]);
    stop();
  });

  it('lets two subscribers of one atom use independent budgets', async () => {
    const source = atom(0);
    const fast: number[] = [];
    const slow: number[] = [];
    let first = true;
    const stopFast = source.subscribe(value => { fast.push(value); });
    const stopSlow = source.subscribe(async value => {
      slow.push(value);
      if (first) { first = false; await gate(); }
    }, { delivery: 'analog' });

    try {
      source.set(1);
      source.set(2);
      source.set(3);

      // The slow subscriber never blocks the fast one.
      expect(fast).toEqual([0, 1, 2, 3]);
      expect(slow).toEqual([0]);

      release();
      for (let index = 0; index < 20 && slow.length < 2; index++) await tick();
      expect(slow).toEqual([0, 3]);
    } finally {
      stopFast();
      stopSlow();
    }
  });

  it('reports discrete overflow through the atom error channel', () => {
    const source = atom(0);
    const errors: Error[] = [];
    const stopError = source.onError(error => errors.push(error));
    let first = true;
    const stop = source.subscribe(async () => {
      if (first) { first = false; await gate(); }
    }, { delivery: 'discrete', capacity: 1 });

    try {
      source.set(1);
      source.set(2);
      expect(errors.length).toBe(1);
      expect(errors[0].message).toContain('capacity');
    } finally {
      release();
      stop();
      stopError();
      source.dispose();
    }
  });

  it('delivers no backlog to a pull subscriber while it is busy', async () => {
    const source = atom(0);
    const seen: number[] = [];
    let first = true;
    const stop = source.subscribe(async value => {
      seen.push(value);
      if (first) { first = false; await gate(); }
    }, { delivery: 'pull' });

    source.set(1);
    source.set(2);
    release();
    await tick();

    expect(seen).toEqual([0]);
    stop();
  });

  it('exposes per-consumer pending and overflow counts through diagnostics', async () => {
    setRuntimeInstrumentationEnabled(true);
    const source = atom(0);
    let first = true;
    const stop = source.subscribe(async () => {
      if (first) { first = false; await gate(); }
    }, { delivery: 'ordered', capacity: 1, overflow: 'drop-oldest' });

    source.set(1);
    source.set(2);
    source.set(3);

    const state = internalRuntime.diagnostics.atomState(source);
    expect(state?.delivery?.length).toBe(1);
    expect(state!.delivery![0]).toEqual(jasmine.objectContaining({
      delivery: 'ordered', capacity: 1, pending: 1, dropped: 2,
    }));

    release();
    await tick();
    stop();
  });
});
