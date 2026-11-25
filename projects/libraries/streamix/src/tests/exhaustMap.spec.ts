import { atom, exhaustMap, from, iterate, pipe } from '@epikodelabs/streamix';

let previousTimeoutInterval = jasmine.DEFAULT_TIMEOUT_INTERVAL;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('exhaustMap', () => {
  beforeAll(() => {
    previousTimeoutInterval = jasmine.DEFAULT_TIMEOUT_INTERVAL;
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 10000;
  });

  afterAll(() => {
    jasmine.DEFAULT_TIMEOUT_INTERVAL = previousTimeoutInterval;
  });

  it('leaves unpulled synchronous source values for later inner streams', async () => {
    const output = pipe(from([1, 2, 3]), exhaustMap((value: number) => Promise.resolve(value * 2)));
    const values: number[] = [];
    for await (const value of iterate(output)) values.push(value);
    expect(values).toEqual([2, 4, 6]);
  });

  it('does not start a second inner stream while the first is active', async () => {
    const subject = atom<number>();
    const results: number[] = [];
    let projectCalls = 0;

    const output = pipe(
      subject,
      exhaustMap((value) => {
        projectCalls++;
        return new Promise<number>((resolve) => setTimeout(() => resolve(value), 20));
      })
    );

    const reader = (async () => {
      for await (const value of iterate(output)) {
        results.push(value);
      }
    })();

    subject.next(1);
    await wait(5);
    subject.next(2);
    subject.next(3);
    await wait(150);
    subject.dispose();
    await reader;

    expect(results).toEqual([1]);
    expect(projectCalls).toBe(1);
  });

  it('restarts after the inner stream completes', async () => {
    const subject = atom<number>();
    const results: number[] = [];
    let projectCalls = 0;

    const output = pipe(
      subject,
      exhaustMap((value) => {
        projectCalls++;
        return new Promise<number>((resolve) => setTimeout(() => resolve(value), 50));
      })
    );

    const reader = (async () => {
      for await (const value of iterate(output)) {
        results.push(value);
      }
    })();

    subject.next(1);
    await wait(10);
    subject.next(2);
    subject.next(3);
    await wait(60);
    subject.next(4);
    await wait(60);
    subject.dispose();
    await reader;

    expect(results).toEqual([1, 4]);
    expect(projectCalls).toBe(2);
  });

  it('propagates inner errors and ignores later sources', async () => {
    const subject = atom<number>();
    const results: number[] = [];

    const output = pipe(
      subject,
      exhaustMap((value) => {
        if (value === 1) {
          return new Promise<number>((resolve) => setTimeout(() => resolve(value), 10));
        }
        if (value === 2) {
          throw new Error('boom');
        }
        return [value];
      })
    );

    const err$ = (async () => {
      try {
        for await (const value of iterate(output)) {
          results.push(value);
        }
        return null;
      } catch (err) {
        return err;
      }
    })();

    subject.next(1);
    await wait(5);
    subject.next(3);
    await wait(10);
    subject.next(2);
    const error = await err$;

    expect(error).toBeInstanceOf(Error);
    expect((error as any)!.message).toBe('boom');
    expect(results).toEqual([1]);
  });

  it('continues to source completion when the outer source has no synchronous buffer hooks', async () => {
    let calls = 0;
    const source = {
      async next() {
        calls++;
        if (calls === 1) {
          return { value: 1, done: false as const };
        }

        return { value: undefined, done: true as const };
      }
    } as AsyncIterator<number>;

    const iterator = exhaustMap((value: number) => [value]).apply(source);

    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it('drops synchronously buffered outer values while an inner stream is active and stops when the source buffer reports done', async () => {
    let calls = 0;
    const source = {
      async next() {
        calls++;
        return calls === 1
          ? { value: 1, done: false as const }
          : { value: undefined, done: true as const };
      },
      pollSync() {
        return calls === 1
          ? { status: 'unavailable' as const }
          : { status: 'available' as const, result: { value: undefined, done: true as const } };
      }
    } as AsyncIterator<number> & {
      pollSync: () => { status: 'unavailable' } | { status: 'available'; result: IteratorResult<number> };
    };

    const iterator = exhaustMap((value: number) => [value]).apply(source);

    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it('pulls plain generators on demand so unproduced values are not dropped', async () => {
    async function* outer() {
      for (let value = 1; value <= 3; value += 1) {
        await wait(1);
        yield value;
      }
    }

    const results: number[] = [];
    for await (const value of iterate(pipe(outer(), exhaustMap(async value => {
      await wait(5);
      return value;
    })))) {
      results.push(value);
    }

    expect(results).toEqual([1, 2, 3]);
  });

  it('supports synchronous projected values and direct return/throw cleanup', async () => {
    const sourceReturn = jasmine.createSpy('sourceReturn').and.resolveTo({ value: undefined, done: true });
    let calls = 0;
    const source = {
      async next() {
        calls++;
        return calls === 1
          ? { value: 2, done: false as const }
          : new Promise<IteratorResult<number>>(() => {});
      },
      return: sourceReturn,
    } as AsyncIterator<number>;

    const iterator = exhaustMap((value: number) => value * 10).apply(source);

    expect(await iterator.next()).toEqual({ value: 20, done: false });
    expect(await iterator.return?.()).toEqual({ value: undefined, done: true });
    expect(sourceReturn).toHaveBeenCalled();

    const throwingIterator = exhaustMap((value: number) => value * 10).apply({
      async next() {
        return { value: 3, done: false as const };
      },
      return: sourceReturn,
    } as AsyncIterator<number>);

    await expectAsync(throwingIterator.throw?.('stop')).toBeRejectedWithError('stop');
  });
});
