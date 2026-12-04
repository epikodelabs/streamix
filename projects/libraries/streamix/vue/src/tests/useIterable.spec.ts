import {
  atom,
  createSubscription,
  derived,
  flow,
  waitForDisposal,
  type Atom,
} from '@epikodelabs/streamix';
import {
  effectScope,
  type EffectScope,
} from 'vue';
import { createIterableBridge, useIterable } from '../lib/useIterable';

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('useIterable', () => {
  it('reads the current value again after an atom recovers without emitting', async () => {
    const source = atom(3);
    const bridge = createIterableBridge(source);
    const failure = new Error('temporarily unavailable');
    expect(bridge.ref.value).toBe(3);
    source.fail(failure);
    expect(() => bridge.ref.value).toThrow(failure);
    source.recover?.();
    expect(bridge.ref.value).toBe(3);
    await bridge.dispose();
    source.dispose();
  });

  it('invalidates its ref when a derived recovers to the same value', async () => {
    const failing = atom(false);
    const failure = new Error('temporary failure');
    const source = derived(() => {
      if (failing.value) throw failure;
      return 10;
    });
    const bridge = createIterableBridge(source);
    try {
      expect(bridge.ref.value).toBe(10);
      failing.next(true);
      expect(() => bridge.ref.value).toThrow(failure);
      failing.next(false);
      expect(bridge.ref.value).toBe(10);
    } finally {
      await bridge.dispose();
      source.dispose();
      failing.dispose();
    }
  });

  let vueScope: EffectScope;

  beforeEach(() => {
    vueScope = effectScope();
  });

  afterEach(() => {
    vueScope.stop();
  });

  it('reads the current Streamix value and stays live', () => {
    const count = atom(0);
    const value = vueScope.run(() => useIterable(count))!;

    expect(value.value).toBe(0);

    count.next(1);
    expect(value.value).toBe(1);
  });

  it('reports a rejected subscription teardown when its scope stops', async () => {
    const failure = new Error('unsubscribe failed');
    const report = spyOn(console, 'error');
    const source = atom('ok');
    const subscribe = source.subscribe.bind(source);
    spyOn(source, 'subscribe').and.callFake(callback => {
      const stop = subscribe(callback);
      return createSubscription(async () => { await stop(); throw failure; });
    });
    vueScope.run(() => useIterable(source));
    vueScope.stop();
    await expectAsync(waitForDisposal(vueScope)).toBeRejectedWith(failure);
    await expectAsync(waitForDisposal(vueScope)).toBeRejectedWith(failure);
    expect(report).toHaveBeenCalledWith(jasmine.stringMatching(/disposal failed/), failure);
    source.dispose();
  });

  it('awaits an attached nested effect scope when stopping its parent', async () => {
    const release = Promise.withResolvers<void>();
    const returnIterator = jasmine.createSpy('iterator return').and.callFake(async (): Promise<IteratorResult<number>> => {
      await release.promise;
      return { done: true, value: undefined };
    });
    const child = vueScope.run(() => {
      const child = effectScope();
      child.run(() => useIterable<number>({
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: returnIterator,
        }),
      }, 0));
      return child;
    })!;
    vueScope.stop();
    let completed = false;
    const closing = waitForDisposal(vueScope).then(() => { completed = true; });
    try {
      await flushMicrotasks();
      expect(returnIterator).toHaveBeenCalledTimes(1);
      expect(completed).toBeFalse();
    } finally {
      release.resolve();
    }
    await Promise.all([closing, waitForDisposal(child)]);
  });

  it('invalidates even when the source emits the same object identity', () => {
    const object = { count: 0 };
    const source = atom(object);
    const value = vueScope.run(() => useIterable(source))!;

    object.count = 1;
    source.next(object);

    expect(value.value).toBe(object);
    expect(value.value.count).toBe(1);
  });

  it('unsubscribes when the current Vue effect scope stops', () => {
    const count = atom(0);

    vueScope.run(() => useIterable(count));
    expect(count.subscriberCount).toBe(1);

    vueScope.stop();
    expect(count.subscriberCount).toBe(0);
  });

  it('fails before subscribing when called without an active Vue effect scope', () => {
    const count = atom(0);

    expect(() => useIterable(count)).toThrowError(/active effectScope/);
    expect(count.subscriberCount).toBe(0);
  });

  it('supports explicit manual ownership outside a Vue effect scope', () => {
    const count = atom(0);
    const bridge = createIterableBridge(count);

    expect(bridge.ref.value).toBe(0);
    expect(count.subscriberCount).toBe(1);

    count.next(1);
    expect(bridge.ref.value).toBe(1);

    bridge.dispose();
    bridge.dispose();
    expect(count.subscriberCount).toBe(0);
  });

  it('disposes a factory-owned source when a manual bridge ends', () => {
    let created!: Atom<number>;
    const bridge = createIterableBridge(() => {
      created = atom(0);
      return created;
    });

    expect(created.disposed).toBe(false);
    bridge.dispose();
    expect(created.disposed).toBe(true);
  });

  it('does not dispose an externally-owned source', () => {
    const count = atom(0);

    vueScope.run(() => useIterable(count));
    vueScope.stop();

    expect(count.disposed).toBe(false);
  });

  it('disposes a factory-owned Streamix source', () => {
    let created!: Atom<number>;

    vueScope.run(() => useIterable(() => {
      created = atom(0);
      return created;
    }));

    expect(created.disposed).toBe(false);
    vueScope.stop();
    expect(created.disposed).toBe(true);
  });

  it('uses initialValue when a dependency source currently exposes undefined', () => {
    const source = atom<number | undefined>(undefined);
    const value = vueScope.run(() => useIterable(source, -1))!;

    expect(value.value).toBe(-1);
  });

  it('keeps serving the last emission after a completed flow disposes itself', async () => {
    const completed = flow(async function* () {
      yield 'Loading tasks…';
      yield 'Tasks synced';
    });

    const value = vueScope.run(() => useIterable(completed))!;

    await flushMicrotasks();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The finished flow disposed its backing atom; the ref must answer with
    // the final emission instead of throwing into every later render.
    expect(value.value).toBe('Tasks synced');
  });

  it('returns to the initial value when a derived reverts to a pending dependency', async () => {
    const gate = atom(false);
    const pendingSource = atom<number>();
    const conditional = derived(() => gate.value ? pendingSource.value : 7);
    const value = vueScope.run(() => useIterable(conditional, -1))!;
    try {
      expect(value.value).toBe(7);
      gate.next(true);
      await flushMicrotasks();
      expect(value.value).toBe(-1);
      pendingSource.next(5);
      await flushMicrotasks();
      expect(value.value).toBe(5);
    } finally {
      conditional.dispose();
      gate.dispose();
      pendingSource.dispose();
    }
  });

  it('serves the retained emission when a source was disposed before the bridge attached', async () => {
    const completed = atom('Final result');
    await completed.dispose();
    expect(completed.disposed).toBeTrue();

    const value = vueScope.run(() => useIterable(completed))!;
    expect(value.value).toBe('Final result');
  });

  it('consumes a plain async iterable and exposes its latest emission', async () => {
    let emit!: (value: number) => void;

    async function* values() {
      while (true) {
        const value = await new Promise<number>((resolve) => {
          emit = resolve;
        });
        yield value;
      }
    }

    const value = vueScope.run(() => useIterable(values(), -1))!;
    expect(value.value).toBe(-1);

    emit(7);
    await flushMicrotasks();

    expect(value.value).toBe(7);
  });

  it('closes a plain async iterator when the Vue effect scope stops', async () => {
    let closed = false;
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: async () => {
            closed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };

    vueScope.run(() => useIterable(source, 0));
    vueScope.stop();
    await flushMicrotasks();

    expect(closed).toBe(true);
  });

  it('disposes an owned async iterable when iterator setup throws', () => {
    let disposed = false;
    const source = {
      [Symbol.asyncIterator]() {
        throw new Error('setup failed');
      },
      dispose: () => { disposed = true; },
    } as unknown as AsyncIterable<number>;

    expect(() => createIterableBridge(() => source, 0)).toThrowError('setup failed');
    expect(disposed).toBeTrue();
  });

  it('reports a rejected unsubscription instead of leaving it unhandled', async () => {
    const errorSpy = spyOn(console, 'error');
    const source = {
      value: 1,
      disposed: false,
      subscribe: () => () => Promise.reject(new Error('unsubscribe failed')),
    } as unknown as import('@epikodelabs/streamix').DependencySource<number>;

    vueScope.run(() => useIterable(source));
    vueScope.stop();
    await expectAsync(waitForDisposal(vueScope)).toBeRejectedWithError('unsubscribe failed');

    expect(errorSpy).toHaveBeenCalledWith(
      jasmine.stringContaining('disposal failed'),
      jasmine.any(Error),
    );
  });

  it('reports a rejected iterator return instead of leaving it unhandled', async () => {
    const errorSpy = spyOn(console, 'error');
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: () => Promise.reject(new Error('return failed')),
        };
      },
    };

    vueScope.run(() => useIterable(source, 0));
    vueScope.stop();
    await expectAsync(waitForDisposal(vueScope)).toBeRejectedWithError('return failed');

    expect(errorSpy).toHaveBeenCalledWith(
      jasmine.stringContaining('disposal failed'),
      jasmine.any(Error),
    );
  });

  it('closes a manually owned async iterator on dispose', async () => {
    let closed = false;
    const source: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: async () => {
            closed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };

    const bridge = createIterableBridge(source, 0);
    bridge.dispose();
    await flushMicrotasks();

    expect(closed).toBe(true);
  });
});
