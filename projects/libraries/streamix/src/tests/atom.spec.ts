import {
  atom,
  createSubscription,
  createTestEnvironment,
  derived,
  flow,
  fromIterator,
  getScheduler,
  PendingAtomError,
  trackDependencies,
  transaction,
  type Readable,
  type DerivedScope,
} from '@epikodelabs/streamix';

const delay = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('Atom System', () => {
  describe('atom()', () => {
    it('keeps a fire-and-forget subscription active without a retained handle', async () => {
      const source = atom(0);
      const seen: number[] = [];
      (() => { source.subscribe(value => seen.push(value)); })();

      expect(source.subscriberCount).toBe(1);
      source.next(1);
      await delay(0);
      expect(seen).toEqual([0, 1]);

      await source.dispose();
      expect(source.subscriberCount).toBe(0);
    });

    it('releases subscription ownership from one atom without touching another', async () => {
      const first = atom(1);
      const second = atom(2);
      const seen: number[] = [];
      const unsubscribe = second.subscribe(value => seen.push(value));
      first.subscribe(() => {});

      await first.dispose();
      second.next(3);
      await delay(0);

      expect(seen).toEqual([2, 3]);
      expect(second.subscriberCount).toBe(1);
      unsubscribe();
      await second.dispose();
    });

    it('keeps repeated subscriptions to the same callback independent', async () => {
      const source = atom(0);
      const seen: number[] = [];
      const listener = (value: number) => { seen.push(value); };
      const first = source.subscribe(listener);
      const second = source.subscribe(listener);
      expect(source.subscriberCount).toBe(2);
      source.next(1);
      await first();
      expect(second.unsubscribed).toBeFalse();
      expect(source.subscriberCount).toBe(1);
      source.next(2);
      expect(seen).toEqual([0, 0, 1, 1, 2]);
      await second();
      await source.dispose();
    });

    it('delivers values written by a subscriber callback sequentially without re-entering it', () => {
      const a = atom(0);
      const order: number[] = [];
      let reentered = false;

      a.subscribe((current) => {
        if (current > 0 && current < 50) {
          a.set(current + 1);
          // If the runtime re-entered this callback synchronously, `order`
          // would already contain the follow-up value at this point.
          reentered = order.includes(current + 1);
        }
        order.push(current);
      });

      a.set(1);

      expect(reentered).toBe(false);
      expect(order).toEqual(
        Array.from({ length: 51 }, (_, index) => index),
      );
    });

    it('should create an atom with initial value', () => {
      const a = atom(42);
      expect(a.value).toBe(42);
      expect(a.safeValue).toBe(42);
      expect(a.disposed).toBe(false);
      expect(a.subscriberCount).toBe(0);
      a.dispose();
    });

    it('should treat a single object argument as an initial value', () => {
      const value = { discrete: false, terminateOnError: true };
      const a = atom(value);

      expect(a.value).toBe(value);
      expect(a.value.discrete).toBe(false);
      a.dispose();
    });

    it('should create an atom without initial value', () => {
      const a = atom<number>();
      const values: number[] = [];

      a.subscribe(value => values.push(value));

      expect(a.hasValue).toBeFalse();
      expect(a.peek()).toBeUndefined();
      expect(a.valueOr(0)).toBe(0);
      expect(() => a.value).toThrowError(PendingAtomError);
      expect(a.safeValue).toBeUndefined();
      expect(values).toEqual([]);

      a.next(3);
      expect(a.hasValue).toBeTrue();
      expect(a.peek()).toBe(3);
      expect(a.value).toBe(3);
      expect(values).toEqual([3]);
      a.dispose();
    });


    it('should replay an explicit undefined initial value', () => {
      const a = atom<number | undefined>(undefined);
      const values: Array<number | undefined> = [];

      a.subscribe(value => values.push(value));

      expect(values).toEqual([undefined]);
      a.dispose();
    });

    it('should replay the current value immediately on subscription', () => {
      const a = atom(42);
      const values: Array<[number, number]> = [];

      a.subscribe((current, previous) => values.push([current, previous]));

      expect(values).toEqual([[42, 42]]);
      a.dispose();
    });

    it('should update value with next()', () => {
      const a = atom(0);
      a.next(5);
      expect(a.value).toBe(5);
      expect(a.previous).toBe(0);
      a.dispose();
    });

    it('should notify on every next() call', async () => {
      const a = atom(0);
      let calls = 0;
      a.subscribe(() => calls++);
      a.next(0); // Same value still notifies
      expect(calls).toBe(2);
      a.next(1);
      expect(calls).toBe(3);
      a.next(1);
      expect(calls).toBe(4);
      a.dispose();
    });

    it('should notify subscribers on change', async () => {
      const a = atom(0);
      let value = 0;
      a.subscribe(v => { value = v; });
      a.next(5);
      expect(value).toBe(5);
      a.dispose();
    });

    it('should pass previous value to subscribers', async () => {
      const a = atom(0);
      const currents: number[] = [];
      const previouses: number[] = [];
      a.subscribe((current, previous) => { currents.push(current); previouses.push(previous); });
      a.next(5);
      a.next(10);
      expect(currents).toEqual([0, 5, 10]);
      expect(previouses).toEqual([0, 0, 5]);
      a.dispose();
    });

    it('should handle multiple subscribers', async () => {
      const a = atom(0);
      let val1 = 0, val2 = 0;
      a.subscribe(v => { val1 = v; });
      a.subscribe(v => { val2 = v; });
      a.next(10);
      await delay(); // Allow microtask queue to drain
      expect(val1).toBe(10);
      expect(val2).toBe(10);
      a.dispose();
    });

    it('should return subscription with unsubscribe', async () => {
      const a = atom(0);
      let calls = 0;
      const unsubscribe = a.subscribe(() => calls++);
      a.next(1);
      await delay(); // Allow microtask queue to drain
      expect(calls).toBe(2);
      unsubscribe();
      a.next(2);
      await delay(); // Allow microtask queue to drain
      expect(calls).toBe(2);
      a.dispose();
    });

    it('should handle errors with onError', async () => {
      const a = atom(0);
      let errorCaught: any = null;
      a.onError(err => { errorCaught = err; });
      a.fail(new Error('test error'));
      expect(errorCaught.message).toBe('test error');
      expect(a.error?.message).toBe('test error');
      a.dispose();
    });

    it('should recover from error state', async () => {
      const a = atom(0, { terminateOnError: false });
      a.fail(new Error('test'));
      expect(a.error.message).toBe('test');
      a.recover?.(); // This will trigger a flush
      expect(a.error).toBeUndefined();
      a.next(5);
      expect(a.value).toBe(5);
      a.dispose();
    });

    it('should keep the last safe value and clear errors via clearError()', () => {
      const a = atom(5, { terminateOnError: false });

      a.fail('boom');

      expect(() => a.value).toThrowError('boom');
      expect(a.safeValue).toBe(5);

      a.clearError?.();

      expect(a.error).toBeUndefined();
      expect(a.value).toBe(5);
      a.dispose();
    });

    it('tracks safeValue in formulas while retaining the last successful value on error', () => {
      const source = atom(2);
      const doubled = derived(() => (source.safeValue as number) * 2);
      expect(doubled.value).toBe(4);
      source.next(3);
      expect(doubled.value).toBe(6);
      source.fail(new Error('source failed'));
      expect(doubled.value).toBe(6);
      source.next(4);
      expect(doubled.value).toBe(8);
      doubled.dispose();
      source.dispose();
    });

    it('should terminate on error when configured', async () => {
      const a = atom(0, { terminateOnError: true });
      a.subscribe(() => {});
      a.fail(new Error('fatal'));
      expect(a.disposed).toBe(true);
      a.dispose();
    });

    it('awaits async disposal handlers after a terminal failure', async () => {
      const a = atom(0, { terminateOnError: true });
      const cleanup = Promise.withResolvers<void>();
      (a as any)._onDispose.add(() => cleanup.promise);
      a.fail(new Error('fatal'));

      let disposed = false;
      const disposal = Promise.resolve(a.dispose()).then(() => { disposed = true; });
      await Promise.resolve();
      expect(disposed).toBeFalse();

      cleanup.resolve();
      await disposal;
      expect(disposed).toBeTrue();
    });

    it('reports async disposal failures after a terminal failure', async () => {
      const a = atom(0, { terminateOnError: true });
      const failure = new Error('cleanup failed');
      (a as any)._onDispose.add(async () => { throw failure; });
      a.fail(new Error('fatal'));

      await expectAsync(a.dispose()).toBeRejectedWith(failure);
    });

    it('should respect maxSubscribers limit', () => {
      const a = atom(0, { maxSubscribers: 2 });
      a.subscribe(() => {});
      a.subscribe(() => {});
      expect(() => a.subscribe(() => {})).toThrow(new Error('Maximum subscriber limit (2) reached')); // No await needed here as it's a sync throw
      a.dispose();
    });


    it('should not schedule error broadcasts when propagateErrors is false', () => {
      const env = createTestEnvironment();

      env.run(() => {
        const a = atom(1, { propagateErrors: false });
        let broadcasts = 0;
        a.subscribe(() => broadcasts++);

        a.fail(new Error('hidden'));

        expect(broadcasts).toBe(1);
        expect(getScheduler().isDirty).toBe(false);
        a.dispose();
      });

      env.reset();
    });
  });

  describe('derived()', () => {
    it('invalidates cached chains on writable failure and same-value recovery', () => {
      const source = atom(2);
      const doubled = derived(() => source.value * 2);
      const chained = derived(() => doubled.value + 1);
      expect(chained.value).toBe(5);
      source.fail(new Error('broken'));
      expect(() => chained.value).toThrowError('broken');
      source.clearError?.();
      expect(chained.value).toBe(5);
      transaction(() => {
        source.fail(new Error('transient'));
        source.recover?.();
      });
      expect(chained.value).toBe(5);
      chained.dispose();
      doubled.dispose();
      source.dispose();
    });

    it('invalidates a cached derived value when a flow fails', async () => {
      const release = Promise.withResolvers<void>();
      const failed = Promise.withResolvers<unknown>();
      const source = flow(async function* () {
        yield 3;
        await release.promise;
        throw new Error('flow failed');
      });
      const doubled = derived(() => source.value * 2);
      const first = Promise.withResolvers<number>();
      const unsubscribe = source.subscribe(value => first.resolve(value));
      source.onError(error => failed.resolve(error));
      try {
        expect(await first.promise).toBe(3);
        expect(doubled.value).toBe(6);
        release.resolve();
        await failed.promise;
        expect(() => doubled.value).toThrowError('flow failed');
      } finally {
        await unsubscribe();
        await doubled.dispose();
        await source.dispose();
      }
    });

    it('recovers a derived atom whose first evaluation threw once a dependency changes', () => {
      const source = atom(1);
      const d = derived(() => {
        if (source.value === 1) throw new Error('not ready');
        return source.value * 2;
      });

      expect(() => d.value).toThrowError('not ready');

      source.set(2);
      expect(d.value).toBe(4);
    });

    it('does not recompute a failing dirty derived on repeated reads', () => {
      let evals = 0;
      const source = atom(1);
      const d = derived(() => {
        evals++;
        throw new Error('zero');
      });
      d.subscribe(() => {});
      try {
        source.set(2); // marks the derived dirty
        expect(() => d.value).toThrowError('zero');
        const afterFirst = evals;
        expect(() => d.value).toThrowError('zero');
        expect(evals).toBe(afterFirst);
      } finally {
        d.dispose();
        source.dispose();
      }
    });

    it('does not recompute a transactional derived read again at commit', () => {
      let evals = 0;
      const source = atom(0);
      const d = derived(() => {
        evals++;
        return source.value * 10;
      });
      d.subscribe(() => {});
      try {
        transaction(() => {
          source.set(2);
          expect(d.value).toBe(20);
        });
        // Initial subscribe + the transactional read; the commit must only
        // broadcast, not recompute.
        expect(evals).toBe(2);
      } finally {
        d.dispose();
        source.dispose();
      }
    });

    it('should track dependencies read outside derived scopes', () => {
      const left = atom(2);
      const right = atom(3);

      const tracked = trackDependencies(() => left.value + right.value);

      expect(tracked.result).toBe(5);
      expect(Array.from(tracked.dependencies)).toEqual([left, right]);

      left.dispose();
      right.dispose();
    });

    it('should compute sync derived value from self.use atoms', () => {
      const source = atom(5);

      const doubled = derived((self: DerivedScope) => {
        const s = self.use(source);
        return s.value * 2;
      });

      expect(doubled.value).toBe(10);
      source.next(10);
      expect(doubled.value).toBe(20);

      source.dispose();
      doubled.dispose();
    });

    it('should compute sync derived from multiple self.use atoms', () => {
      const a = atom(1);
      const b = atom(2);

      const sum = derived((self: DerivedScope) => {
        const [x, y] = self.use(a, b);
        return x.value + y.value;
      });

      expect(sum.value).toBe(3);
      a.next(5);
      expect(sum.value).toBe(7);
      b.next(10);
      expect(sum.value).toBe(15);

      a.dispose();
      b.dispose();
      sum.dispose();
    });

    it('should track single and multiple atom value reads', () => {
      const a = atom(1);
      const b = atom(2);

      const total = derived(() => {
        const single = a.value;
        const [left, right] = [a.value, b.value];
        return single + left + right;
      });

      expect(total.value).toBe(4);

      a.next(3);
      expect(total.value).toBe(8);

      b.next(5);
      expect(total.value).toBe(11);

      a.dispose();
      b.dispose();
      total.dispose();
    });

    it('should throw on circular dependency', () => {
      let derivedAtom: Readable<any>;
      const source = atom(0);

      expect(() => {
        derivedAtom = derived((self: DerivedScope) => {
          const s = self.use(source);
          return derivedAtom ? derivedAtom.value : s.value;
        });
        derivedAtom.value;
      }).toThrow(new Error('Circular dependency detected in derived()'));

      source.dispose();
    });

    it('should support sync derived formulas that read intermediate values explicitly', () => {
      const source = atom(3);

      const generated = derived<number>((self: DerivedScope) => {
        const current = self.read(source);
        const incremented = current + 1;
        return incremented * 2;
      });

      expect(generated.value).toBe(8);

      source.next(4);
      expect(generated.value).toBe(10);

      source.dispose();
      generated.dispose();
    });

    it('should support class-based computables init and dispose hooks', () => {
      const source = atom(2);
      let initialized = 0;
      let disposed = 0;

      class CounterComputable {
        multiplier = 1;

        onInit() {
          initialized++;
          this.multiplier = 3;
        }

        compute(self: DerivedScope) {
          return self.read(source) * this.multiplier;
        }

        onDispose() {
          disposed++;
        }
      }

      const computed = derived<number>(CounterComputable as any);

      expect(initialized).toBe(1);
      expect(computed.value).toBe(6);

      source.next(4);
      expect(computed.value).toBe(12);

      computed.dispose();
      expect(disposed).toBe(1);

      source.dispose();
    });

    it('should proxy atom properties on class-based computables', () => {
      const price = atom(2);
      const tax = atom(3);

      class InvoiceComputable {
        price = price;
        tax = tax;

        compute(self: DerivedScope) {
          return (self as any).price.value + (self as any).tax.value;
        }
      }

      const total = derived<number>(InvoiceComputable as any);

      expect(total.value).toBe(5);

      price.next(4);
      expect(total.value).toBe(7);

      tax.next(6);
      expect(total.value).toBe(10);

      price.dispose();
      tax.dispose();
      total.dispose();
    });

    it('should handle errors in derived', () => {
      const source = atom(0);

      const d = derived((self: DerivedScope) => {
        const s = self.use(source);
        if (s.value > 10) throw new Error('Too high');
        return s.value;
      }, { terminateOnError: false });

      expect(d.value).toBe(0);
      source.next(15);
      expect(() => d.value).toThrow(new Error('Too high'));

      source.next(5);
      expect(d.value).toBe(5);

      source.dispose();
      d.dispose();
    });

    it('should terminate on error when configured', () => {
      const d = derived(() => {
        throw new Error('fatal');
      }, { terminateOnError: true });

      expect(() => d.value).toThrow(new Error('fatal'));
      expect(d.disposed).toBe(true);

      d.dispose();
    });


    it('should track foreign atom-like dependencies via subscribe fallback', async () => {
      let current = 1;
      let previous = 1;
      const subscribers = new Set<(current: number, previous: number) => void>();

      const foreignAtom = {
        type: 'atom' as const,
        get value() { return current; },
        get safeValue() { return current; },
        get previous() { return previous; },
        get disposed() { return false; },
        get dirty() { return false; },
        get error() { return undefined; },
        subscribe(callback?: (current: number, previous: number) => void) {
          if (!callback) {
            return (() => {}) as any;
          }

          subscribers.add(callback);
          return (() => {
            subscribers.delete(callback);
          }) as any;
        },
        onError() {
          return (() => {}) as any;
        },
        [Symbol.asyncIterator]() {
          throw new Error('not used in this test');
        },
      };

      const doubled = derived((self: DerivedScope) => self.read(foreignAtom) * 2);

      expect(doubled.value).toBe(2);

      previous = current;
      current = 3;
      for (const subscriber of Array.from(subscribers)) {
        subscriber(current, previous);
      }

      expect(doubled.value).toBe(6);

      doubled.dispose();
    });

    for (const terminateOnError of [false, true]) {
      it(`delivers errors from a foreign dependency with terminateOnError=${terminateOnError}`, () => {
        let current = 1;
        const listeners = new Set<(value: number, previous: number) => void>();
        const foreign = {
          get value() { return current; },
          subscribe(listener?: (value: number, previous: number) => void) {
            if (listener) listeners.add(listener);
            return createSubscription(() => { if (listener) listeners.delete(listener); });
          },
        };
        const output = derived(self => {
          const value = self.read(foreign);
          if (value === 2) throw 'foreign failure';
          return value;
        }, { terminateOnError });
        const onError = jasmine.createSpy('onError');
        try {
          expect(output.value).toBe(1);
          output.onError(onError);
          current = 2;
          for (const listener of listeners) listener(2, 1);
          expect(onError).toHaveBeenCalledOnceWith(new Error('foreign failure'));
          expect(output.disposed).toBe(terminateOnError);
        } finally {
          output.dispose();
        }
      });
    }

    it('should notify onError subscribers immediately when a derived atom is already in error state', () => {
      const broken = derived(() => {
        throw new Error('boom');
      }, { terminateOnError: false });

      expect(() => broken.value).toThrowError('boom');

      let message = '';
      broken.onError(err => {
        message = err.message;
      });

      expect(message).toBe('boom');
      broken.dispose();
    });

    it('should reject promise-returning derived formulas and direct users to flow()', () => {
      const source = atom(1);
      const broken = derived((async (self: DerivedScope) => self.read(source) * 2) as any);

      expect(() => broken.value).toThrowError(
        'derived() formulas must return synchronously. Use flow() for async work.'
      );

      source.dispose();
      broken.dispose();
    });

    it('closes a generator that yields a promise and reports the synchronous-only error', () => {
      const cleanup = jasmine.createSpy('generator cleanup');
      function* formula() {
        try {
          yield Promise.resolve(1);
          return 2;
        } finally {
          cleanup();
        }
      }
      // @ts-expect-error Only readable sources can be yielded by a derived formula.
      const broken = derived(formula);
      try {
        expect(() => broken.value).toThrowError(/must return synchronously/);
        expect(cleanup).toHaveBeenCalledTimes(1);
      } finally {
        broken.dispose();
      }
    });

    it('should compute and replay a derived current value on subscription', () => {
      const source = atom(4);
      const doubled = derived(() => source.value * 2);
      const values: number[] = [];

      doubled.subscribe(value => values.push(value));

      expect(values).toEqual([8]);

      source.next(5);
      expect(values).toEqual([8, 10]);

      source.dispose();
      doubled.dispose();
    });

    it('should expose derived subscriberCount as subscriptions change', () => {
      const source = atom(1);
      const doubled = derived((self: DerivedScope) => self.read(source) * 2);

      const unsubA = doubled.subscribe(() => {});
      const unsubB = doubled.subscribe(() => {});

      expect(doubled.subscriberCount).toBe(2);

      unsubA();
      expect(doubled.subscriberCount).toBe(1);

      unsubB();
      expect(doubled.subscriberCount).toBe(0);

      source.dispose();
      doubled.dispose();
    });

    it('should expose derived atoms as async iterables', () => {
      const doubled = derived(() => 2);
      const iterator = doubled[Symbol.asyncIterator]() as AsyncIterableIterator<number>;

      expect(typeof iterator.next).toBe('function');
      expect(iterator[Symbol.asyncIterator]()).toBe(iterator);
      doubled.dispose();
    });

    it('should replace dependencies when a later run takes a different branch', () => {
      const useA = atom(true);
      const a = atom(1);
      const b = atom(2);

      let evaluations = 0;
      const d = derived((self: DerivedScope) => {
        evaluations++;
        const flag = self.use(useA);
        return flag.value ? self.use(a).value : self.use(b).value;
      });

      // First run reads `a` (branch taken: useA === true).
      expect(d.value).toBe(1);
      expect(evaluations).toBe(1);

      // Switch branches: this run reads `b` instead of `a`.
      useA.next(false);
      expect(d.value).toBe(2);
      expect(evaluations).toBe(2);

      // The inactive branch no longer invalidates this formula.
      a.next(99);
      expect(evaluations).toBe(2);
      expect(d.value).toBe(2); // value unchanged: current run still reads `b`

      // `b` remains the live dependency and still drives the value.
      b.next(20);
      expect(d.value).toBe(20);
      expect(evaluations).toBe(3);

      // Switching back restores `a` and removes `b`.
      useA.next(true);
      expect(d.value).toBe(99);
      expect(evaluations).toBe(4);
      b.next(30);
      expect(d.value).toBe(99);
      expect(evaluations).toBe(4);

      useA.dispose();
      a.dispose();
      b.dispose();
      d.dispose();
    });

    it('should reject invalid derived inputs', () => {
      expect(() => (derived as any)(123)).toThrowError('derived() requires a function as the first argument');
    });
  });

  describe('flow()', () => {
    it('should derive through two independently asynchronous flows and nested derived atoms', async () => {
      let emitLeft!: (value: number) => void;
      let emitRight!: (value: number) => void;

      const left = flow<number>(async function* () {
        while (true) {
          yield await new Promise<number>(resolve => { emitLeft = resolve; });
        }
      });
      const right = flow<number>(async function* () {
        while (true) {
          yield await new Promise<number>(resolve => { emitRight = resolve; });
        }
      });
      const total = derived(() => {
        const leftValue = left.value;
        const rightValue = right.value;
        return leftValue === undefined || rightValue === undefined
          ? undefined
          : leftValue + rightValue;
      });
      const labelledTotal = derived(() => {
        const value = total.value;
        return value === undefined ? 'pending' : `total:${value}`;
      });
      const values: string[] = [];
      // Standalone flows are lazy. Keep each source active while this test
      // controls their independent emissions.
      const stopLeft = left.subscribe(() => {});
      const stopRight = right.subscribe(() => {});
      const unsubscribe = labelledTotal.subscribe(value => values.push(value));

      // The two flows start independently. A downstream derived atom must wait
      // for both values without losing the first flow's emission. While a
      // dependency is unavailable the chain exposes NO_INITIAL_VALUE and emits
      // nothing — sentinel states are not broadcast.
      await delay();
      emitLeft(2);
      await delay();
      expect(values).toEqual([]);

      emitRight(3);
      await delay();
      expect(values).toEqual(['total:5']);

      emitLeft(7);
      await delay();
      expect(values).toEqual(['total:5', 'total:10']);

      unsubscribe();
      stopLeft();
      stopRight();
      labelledTotal.dispose();
      total.dispose();
      left.dispose();
      right.dispose();
    });

    it('does not activate a lazy flow through a derived subscription', async () => {
      let starts = 0;
      const source = flow(async function* () {
        starts += 1;
        yield 1;
      });
      const doubled = derived(() => (source.value as number) * 2);
      const values: number[] = [];
      const stopDerived = doubled.subscribe(value => values.push(value));

      await delay();
      expect(starts).toBe(0);
      expect(values).toEqual([]);

      const stopFlow = source.subscribe(() => {});
      await delay();
      expect(starts).toBe(1);
      expect(doubled.value).toBe(2);

      stopFlow();
      stopDerived();
      doubled.dispose();
      source.dispose();
    });

    it('should allow a flow-backed atom to depend on a derived atom', async () => {
      const source = atom(2);
      const doubled = derived(() => source.value * 2);
      const asynchronous = flow(async function* () {
        yield doubled.value + 1;
      });
      const result = derived(() => {
        const value = asynchronous.value;
        return value === undefined ? undefined : value * 10;
      });
      const values: Array<number | undefined> = [];
      const stopFlow = asynchronous.subscribe(() => {});
      const unsubscribe = result.subscribe(value => values.push(value));

      await delay();
      expect(values).toContain(50);
      expect(result.value).toBe(50);

      unsubscribe();
      stopFlow();
      result.dispose();
      asynchronous.dispose();
      doubled.dispose();
      source.dispose();
    });

    it('should seed flow atoms from another atom safeValue', async () => {
      const source = atom(7);
      const streamed = flow(source);
      const values: number[] = [];

      expect(streamed.value).toBe(7);

      const unsubscribe = streamed.subscribe(value => values.push(value));
      source.next(9);
      await delay(10);

      expect(values).toEqual([7, 9]);

      unsubscribe();
      streamed.dispose();
      source.dispose();
    });

    it('should replay an explicit undefined current value through a flow', async () => {
      const source = atom<number | undefined>(undefined);
      const streamed = flow(source);
      const values: Array<number | undefined> = [];
      const unsubscribe = streamed.subscribe(value => values.push(value));

      expect(values).toEqual([undefined]);

      source.next(5);
      await delay(10);
      expect(values).toEqual([undefined, 5]);

      unsubscribe();
      streamed.dispose();
      source.dispose();
    });

    it('should not replay a value for a flow whose source has not emitted yet', async () => {
      const source = atom<number>();
      const streamed = flow(source);
      const values: number[] = [];
      const unsubscribe = streamed.subscribe(value => values.push(value));

      expect(values).toEqual([]);

      source.next(5);
      await delay(10);

      expect(values).toEqual([5]);

      unsubscribe();
      streamed.dispose();
      source.dispose();
    });

    it('should replay a flow current value to late subscribers', async () => {
      const source = atom(1);
      const streamed = flow(source);
      const first: number[] = [];
      const second: number[] = [];

      const unsubscribeFirst = streamed.subscribe(value => first.push(value));
      expect(first).toEqual([1]);

      source.next(2);
      await delay(10);
      expect(first).toEqual([1, 2]);

      const unsubscribeSecond = streamed.subscribe(value => second.push(value));
      expect(second).toEqual([2]);

      source.next(3);
      await delay(10);
      expect(first).toEqual([1, 2, 3]);
      expect(second).toEqual([2, 3]);

      unsubscribeSecond();
      unsubscribeFirst();
      streamed.dispose();
      source.dispose();
    });

    it('should handle async iterable source', async () => {
      async function* generate() {
        yield 1;
        yield 2;
        yield 3;
      }
      
      const f = flow(generate());
      let values: number[] = [];
      f.subscribe(v => values.push(v));
      
      await delay(50);
      expect(values).toEqual([1, 2, 3]);
      f.dispose();
    });

    it('should handle sync iterable source', async () => { // Make it async to use await delay
      function* generate() {
        yield 1;
        yield 2;
        yield 3;
      }
      
      const f = flow(generate());
      let values: number[] = [];
      f.subscribe(v => values.push(v));
      
      await delay(50); // Allow microtask queue to drain for sync flow to complete
      expect(values).toEqual([1, 2, 3]);
      f.dispose();
    });

    it('should handle source factory function', async () => {
      const f = flow(async function*() {
        yield 1;
        yield 2;
        yield 3;
      });
      
      let values: number[] = [];
      f.subscribe(v => values.push(v));
      
      await delay(50);
      expect(values).toEqual([1, 2, 3]);
      f.dispose();
    });

    it('should support abort signal', async () => {
      const f = flow(async function*(signal?: AbortSignal) {
        let i = 0;
        while (!signal?.aborted) {
          yield i++;
          await delay(10);
        }
      });
      
      let values: number[] = [];
      const unsubscribe = f.subscribe(v => values.push(v));
      
      await delay(30);
      unsubscribe();
      
      expect(values.length).toBeLessThan(5);
      f.dispose();
    });

    it('should handle errors', async () => {
      const f = flow(async function*() {
        yield 1;
        throw new Error('test error');
      });
      
      let error: any = null;
      f.onError(err => { error = err; });
      f.subscribe(() => {});

      await delay(50);
      expect(error?.message).toBe('test error');
      f.dispose();
    });

    it('should not double-report flow errors and should honor terminateOnError false', async () => {
      let optionErrors = 0;
      let subscriptionErrors = 0;

      const f = flow(async function*() {
        yield 1;
        throw new Error('boom');
      }, {
        terminateOnError: false,
        onError: () => { optionErrors++; },
      });

      f.onError(() => { subscriptionErrors++; });
      f.subscribe(() => {});

      await delay(50);

      expect(optionErrors).toBe(1);
      expect(subscriptionErrors).toBe(1);
      expect(f.disposed).toBe(false);
      expect(f.safeValue).toBe(1);
      expect(() => f.value).toThrowError('boom');
      f.dispose();
    });

    it('retains a recoverable failure across an idle unsubscribe', async () => {
      const f = fromIterator((async function* () { throw new Error('boom'); })());
      const errors: Error[] = [];
      f.onError(error => errors.push(error));
      const unsubscribe = f.subscribe(() => {});

      await delay(30);
      unsubscribe();
      await delay(20);

      expect(errors.map(error => error.message)).toEqual(['boom']);
      expect(f.disposed).toBeFalse();
      expect(() => f.value).toThrowError('boom');
      await f.dispose();
    });

    it('restarts a recoverable flow when a tracked dependency changes', async () => {
      const dep = atom(0);
      let starts = 0;
      const f = flow(() => {
        starts++;
        dep.value;
        return (async function* () { throw new Error('boom'); })();
      });
      const unsubscribe = f.subscribe(() => {});

      await delay(30);
      expect(starts).toBe(1);
      expect(() => f.value).toThrowError('boom');

      dep.next(1);
      await delay(30);
      expect(starts).toBe(2);

      unsubscribe();
      await f.dispose();
      dep.dispose();
    });

    it('clears a retained failure after a dependency-triggered restart succeeds', async () => {
      const dep = atom(0);
      let fail = true;
      const f = flow(() => {
        dep.value;
        return (async function* () {
          if (fail) throw new Error('boom');
          yield 5;
        })();
      });
      const unsubscribe = f.subscribe(() => {});

      await delay(30);
      expect(() => f.value).toThrowError('boom');

      fail = false;
      dep.next(1);
      await delay(30);
      expect(f.value).toBe(5);
      expect(f.error).toBeUndefined();

      unsubscribe();
      await f.dispose();
      dep.dispose();
    });

    it('should notify late onError subscribers immediately for failed flows', async () => {
      const f = flow(async function*() {
        throw new Error('late boom');
      }, { terminateOnError: false });

      f.subscribe(() => {});
      await delay(30);

      let message = '';
      f.onError(err => {
        message = err.message;
      });

      expect(message).toBe('late boom');
      f.dispose();
    });

    it('should terminate flows on errors when configured', async () => {
      const f = flow(async function*() {
        yield 1;
        throw new Error('fatal flow');
      }, { terminateOnError: true });

      f.subscribe(() => {});
      await delay(30);

      expect(f.disposed).toBe(true);
    });

    it('should expose flow subscriberCount as subscriptions change', () => {
      const source = atom(1);
      const f = flow(source);

      const unsubA = f.subscribe(() => {});
      const unsubB = f.subscribe(() => {});

      expect(f.subscriberCount).toBe(2);

      unsubA();
      expect(f.subscriberCount).toBe(1);

      unsubB();
      expect(f.subscriberCount).toBe(0);

      f.dispose();
      source.dispose();
    });

    it('should handle concurrent dispose() calls without duplicate cleanup', async () => {
      let cleanups = 0;
      const f = flow(async function*() {
        try {
          while (true) {
            yield 1;
            await delay(10);
          }
        } finally {
          cleanups++;
          await delay(30);
        }
      });

      f.subscribe(() => {});
      await delay(20);

      f.dispose();
      f.dispose();
      f.dispose();

      await delay(100);
      expect(f.disposed).toBe(true);
      expect(cleanups).toBe(1);
    });

    it('should teardown previous iteration on dependency-triggered restart', async () => {
      const dep = atom(0);
      let cleanups = 0;
      let starts = 0;

      const f = flow((signal?: AbortSignal) => {
        starts++;
        dep.value; // track dependency
        return (async function* () {
          try {
            yield starts;
            while (!signal?.aborted) {
              await delay(10);
            }
          } finally {
            cleanups++;
          }
        })();
      });

      f.subscribe(() => {});
      await delay(30);
      expect(starts).toBe(1);
      expect(cleanups).toBe(0);

      dep.next(1); // trigger restart
      await delay(30);

      expect(starts).toBe(2);
      expect(cleanups).toBe(1); // old iteration cleaned up

      f.dispose();
      dep.dispose();
    });

  });


  describe('transaction()', () => {
    it('updates previous for writes made by subscribers during a transaction commit', () => {
      const a = atom(0);
      const seen: Array<[number, number]> = [];

      a.subscribe((current, previous) => {
        if (current === 1) a.set(2);
        // Verify the immutable snapshot delivered with this notification.
        // Reading a.previous after the nested write observes the newer atom state.
        seen.push([current, previous]);
      });

      transaction(() => a.set(1));

      expect(seen).toEqual([[0, 0], [1, 0], [2, 1]]);
      expect(a.previous).toBe(1);
    });

    it('should batch discrete atom writes into one notification', () => {
      const a = atom(0);
      const values: Array<[number, number]> = [];
      a.subscribe((current, previous) => values.push([current, previous]));

      transaction(() => {
        a.next(1);
        a.next(2);
        a.next(3);
        expect(a.value).toBe(3);
        expect(a.dirty).toBe(true);
        expect(getScheduler().isDirty).toBe(true);
        expect(values).toEqual([[0, 0]]);
      });

      expect(values).toEqual([[0, 0], [3, 0]]);
      expect(a.previous).toBe(0);
      expect(a.dirty).toBe(false);
      expect(getScheduler().isDirty).toBe(false);
      a.dispose();
    });

    it('should defer derived recomputation until commit', () => {
      const left = atom(1);
      const right = atom(2);
      const total = derived(() => left.value + right.value);
      const values: number[] = [];
      total.subscribe(value => values.push(value));

      expect(total.value).toBe(3);

      transaction(() => {
        left.set(10);
        right.set(20);
        expect(values).toEqual([3]);
      });

      expect(total.value).toBe(30);
      expect(values).toEqual([3, 30]);
      left.dispose();
      right.dispose();
      total.dispose();
    });

    it('publishes one derived notification with pre-transaction previous after a mid-transaction read', async () => {
      const source = atom(1);
      const doubled = derived(() => source.value * 2);
      const events: Array<[number, number]> = [];
      doubled.subscribe((value, previous) => events.push([value, previous]));
      await delay(0);
      events.length = 0;

      transaction(() => {
        source.set(2);
        expect(doubled.value).toBe(4);
        source.set(3);
      });

      expect(events).toEqual([[6, 2]]);
      source.dispose();
      doubled.dispose();
    });

    it('publishes no derived notification when a mid-transaction read ends net-zero', async () => {
      const source = atom(1);
      const doubled = derived(() => source.value * 2);
      const events: Array<[number, number]> = [];
      doubled.subscribe((value, previous) => events.push([value, previous]));
      await delay(0);
      events.length = 0;

      transaction(() => {
        source.set(2);
        expect(doubled.value).toBe(4);
        source.set(1);
      });

      expect(events).toEqual([]);
      expect(doubled.value).toBe(2);
      source.dispose();
      doubled.dispose();
    });

    it('notifies equal writes directly but suppresses them inside a transaction', () => {
      const a = atom(1);
      const seen: number[] = [];
      a.subscribe(value => seen.push(value));
      seen.length = 0;

      a.set(1);
      expect(seen).toEqual([1]);

      seen.length = 0;
      transaction(() => a.set(1));
      expect(seen).toEqual([]);
      a.dispose();
    });

    it('suppresses same-reference and change-then-restore transactions', () => {
      const value = { count: 0 };
      const a = atom(value);
      const seen: unknown[] = [];
      a.subscribe(current => seen.push(current));
      seen.length = 0;

      value.count = 1;
      a.set(value);
      expect(seen).toEqual([value]);

      value.count = 2;
      a.set(value);
      seen.length = 0;
      transaction(() => { a.set(value); });
      expect(seen).toEqual([]);

      transaction(() => {
        a.set({ count: 3 });
        transaction(() => a.set(value));
      });
      expect(seen).toEqual([]);
      a.dispose();
    });

    it('should merge nested transactions into the outer commit', () => {
      const a = atom(0);
      const b = atom(0);
      const snapshots: Array<[number, number]> = [];
      const combined = derived(() => [a.value, b.value] as [number, number]);
      combined.subscribe(value => snapshots.push(value));
      void combined.value;

      transaction(() => {
        a.set(1);
        transaction(() => {
          b.set(2);
        });
        expect(snapshots).toEqual([[0, 0]]);
      });

      expect(snapshots).toEqual([[0, 0], [1, 2]]);
      a.dispose();
      b.dispose();
      combined.dispose();
    });

    it('should commit writes before rethrowing an error', () => {
      const a = atom(0);
      const values: number[] = [];
      a.subscribe(value => values.push(value));

      expect(() => transaction(() => {
        a.set(1);
        throw new Error('boom');
      })).toThrow(new Error('boom'));

      expect(a.value).toBe(1);
      expect(values).toEqual([0, 1]);
      a.dispose();
    });

    it('should reject async callbacks at runtime when type checking is bypassed', () => {
      const callback = (async () => 1) as any;
      expect(() => transaction(callback)).toThrowError(TypeError, 'transaction() callback must be synchronous');
    });
  });

  describe('demand-aware derived execution', () => {
    it('does not evaluate an abandoned derived after upstream writes', () => {
      const source = atom(1);
      let evaluations = 0;
      const doubled = derived(() => {
        evaluations++;
        return source.value * 2;
      });

      expect(doubled.value).toBe(2);
      expect(evaluations).toBe(1);

      source.set(2);
      source.set(3);
      expect(evaluations).toBe(1);

      expect(doubled.value).toBe(6);
      expect(evaluations).toBe(2);
      source.dispose();
      doubled.dispose();
    });

    it('executes only demanded branches once per epoch in depth order', () => {
      const source = atom(1);
      const evaluations: string[] = [];
      let abandonedRuns = 0;
      const left = derived(() => {
        evaluations.push('left');
        return source.value + 1;
      });
      const right = derived(() => {
        evaluations.push('right');
        return source.value + 2;
      });
      const abandoned = derived(() => {
        abandonedRuns++;
        return source.value * 10;
      });
      const total = derived(() => {
        evaluations.push('total');
        return left.value + right.value;
      });

      expect(total.value).toBe(5);
      expect(abandoned.value).toBe(10);
      // The first evaluation enters `total`, then pulls both branches.
      expect(evaluations).toEqual(['total', 'left', 'right']);
      expect(abandonedRuns).toBe(1);

      const seen: number[] = [];
      const stop = total.subscribe(value => seen.push(value));
      evaluations.length = 0;
      source.set(2);

      expect(evaluations).toEqual(['left', 'right', 'total']);
      expect(seen.at(-1)).toBe(7);
      expect(abandonedRuns).toBe(1);

      stop();
      source.dispose();
      left.dispose();
      right.dispose();
      abandoned.dispose();
      total.dispose();
    });

    it('recomputes a dormant derived exactly once when a subscriber attaches', () => {
      const source = atom(1);
      let evaluations = 0;
      const doubled = derived(() => {
        evaluations++;
        return source.value * 2;
      });

      expect(doubled.value).toBe(2);
      source.set(2);
      expect(evaluations).toBe(1);

      const seen: number[] = [];
      const stop = doubled.subscribe(value => seen.push(value));

      expect(evaluations).toBe(2);
      expect(seen).toEqual([4]);
      expect(doubled.value).toBe(4);
      expect(evaluations).toBe(2);

      stop();
      source.dispose();
      doubled.dispose();
    });
  });

});
