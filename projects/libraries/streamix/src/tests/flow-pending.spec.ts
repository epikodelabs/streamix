import { atom, disposeAsync, flow } from '@epikodelabs/streamix';
import { getCurrentFormulaContext, type DependencySource } from '../lib/atoms/atom';
import { createSubscription } from '../lib/atoms/subscription';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('flow pending dependencies', () => {
  it('ignores a synchronous dependency replay and restarts once on a later write', async () => {
    let current = 1;
    const listeners = new Set<(value: number, previous: number) => unknown>();
    const dependency: DependencySource<number> = {
      get value() {
        getCurrentFormulaContext()?.dependencies.add(this);
        return current;
      },
      subscribe(callback) {
        if (!callback) return createSubscription(() => {});
        listeners.add(callback);
        void callback(current, current);
        return createSubscription(() => { listeners.delete(callback); });
      },
    };
    let starts = 0;
    const source = flow(signal => {
      if (++starts > 2) throw new Error('Unexpected flow restart');
      const value = dependency.value;
      return {
        async *[Symbol.asyncIterator]() {
          yield value;
          if (!signal.aborted) {
            await new Promise<void>(resolve => {
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
          }
        },
      };
    });
    const seen: number[] = [];
    source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(starts).toBe(1);
      expect(seen).toEqual([1]);
      expect(listeners.size).toBe(1);

      current = 2;
      for (const listener of [...listeners]) listener(current, 1);
      await wait(10);
      expect(starts).toBe(2);
      expect(seen).toEqual([1, 2]);
      expect(listeners.size).toBe(1);
    } finally {
      await disposeAsync(source);
    }
    expect(listeners.size).toBe(0);
  });

  it('reports a superseded iterator cleanup failure when disposed', async () => {
    const dependency = atom(1);
    const failure = new Error('Superseded iterator cleanup failed');
    const releaseCleanup = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const never = new Promise<IteratorResult<number>>(() => {});
    const source = flow<number>(() => {
      const value = dependency.value;
      return {
        [Symbol.asyncIterator]() {
          let emitted = false;
          return {
            next() {
              if (emitted) return never;
              emitted = true;
              return Promise.resolve({ done: false, value } as const);
            },
            async return() {
              if (value === 1) {
                cleanupStarted.resolve();
                await releaseCleanup.promise;
                throw failure;
              }
              return { done: true, value: undefined } as const;
            },
          };
        },
      };
    });
    const seen: number[] = [];
    const errors: unknown[] = [];
    source.onError(error => errors.push(error));
    source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(seen).toEqual([1]);
      dependency.set(2);
      await cleanupStarted.promise;
      await wait(10);
      expect(seen).toEqual([1, 2]);

      releaseCleanup.resolve();
      await wait(10);
      expect(errors).toEqual([]);
      dependency.set(3);
      await wait(10);
      expect(seen).toEqual([1, 2, 3]);
      await expectAsync(disposeAsync(source)).toBeRejectedWith(failure);
    } finally {
      releaseCleanup.resolve();
      source.dispose();
      dependency.dispose();
    }
  });

  it('restarts after installing a watcher that synchronously reports a change', async () => {
    let current = 1;
    let activeWatchers = 0;
    const dependency: DependencySource<number> = {
      get value() {
        getCurrentFormulaContext()?.dependencies.add(this);
        return current;
      },
      subscribe(callback) {
        activeWatchers++;
        if (current === 1) {
          current = 2;
          void callback?.(2, 1);
        }
        return createSubscription(() => { activeWatchers--; });
      },
    };
    const source = flow(() => [dependency.value]);
    const seen: number[] = [];
    source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(seen).toEqual([2]);
      expect(activeWatchers).toBe(0);
    } finally {
      await disposeAsync(source);
    }
  });

  it('waits for a synchronously read uninitialized atom without failing', async () => {
    const dependency = atom<number>();
    const source = flow(() => [dependency.value * 2]);
    const seen: number[] = [];
    const errors: unknown[] = [];
    const stopErrors = source.onError(error => errors.push(error));
    const stop = source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(errors).toEqual([]);
      expect(seen).toEqual([]);

      dependency.set(5);
      await wait(20);

      expect(errors).toEqual([]);
      expect(seen).toEqual([10]);
    } finally {
      stop();
      stopErrors();
      source.dispose();
      dependency.dispose();
    }
  });

  it('observes dependencies before surfacing a synchronous setup failure', async () => {
    const dependency = atom(0);
    const source = flow(() => {
      const value = dependency.value;
      if (value === 0) throw new Error('setup failed');
      return [value];
    });
    const seen: number[] = [];
    const errors: unknown[] = [];
    const stopErrors = source.onError(error => errors.push(error));
    const stop = source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(errors.map(error => (error as Error).message)).toEqual(['setup failed']);
      expect(seen).toEqual([]);

      dependency.set(5);
      await wait(20);
      expect(source.error).toBeUndefined();
      expect(seen).toEqual([5]);
    } finally {
      stop();
      stopErrors();
      source.dispose();
      dependency.dispose();
    }
  });
});
