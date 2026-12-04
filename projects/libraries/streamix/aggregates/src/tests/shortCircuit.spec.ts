import { disposeAsync, pipe } from '@epikodelabs/streamix';
import { every, none, some } from '@epikodelabs/streamix/aggregates';

/**
 * The short-circuit aggregates (every / some / none) must close their source
 * when they finish early, otherwise the underlying generator stays suspended
 * mid-stream and any resources it holds (open HTTP bodies, timers, locks)
 * are never released.
 */
describe('short-circuit aggregates close the source', () => {
  async function* trackingSource<T>(values: T[], onFinally: () => void): AsyncGenerator<T> {
    try {
      for (const value of values) {
        yield value;
      }
    } finally {
      onFinally();
    }
  }

  async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];
    for await (const value of source) {
      out.push(value);
    }
    return out;
  }

  it('some() closes the source after the first match', async () => {
    let finalized = false;
    const stream = pipe(
      trackingSource([1, 2, 3], () => { finalized = true; }),
      some((value: number) => value === 2),
    );

    expect(await collect(stream)).toEqual([true]);
    expect(finalized).toBe(true);
  });

  it('every() closes the source after the first failure', async () => {
    let finalized = false;
    const stream = pipe(
      trackingSource([1, 2, 3], () => { finalized = true; }),
      every((value: number) => value < 2),
    );

    expect(await collect(stream)).toEqual([false]);
    expect(finalized).toBe(true);
  });

  it('none() closes the source after the first match', async () => {
    let finalized = false;
    const stream = pipe(
      trackingSource([1, 2, 3], () => { finalized = true; }),
      none((value: number) => value === 3),
    );

    expect(await collect(stream)).toEqual([false]);
    expect(finalized).toBe(true);
  });

  it('calls upstream return exactly once after short-circuiting', async () => {
    for (const [name, operator] of [
      ['some', some<number>(() => true)],
      ['every', every<number>(() => false)],
      ['none', none<number>(() => true)],
    ] as const) {
      let returns = 0;
      const input: AsyncIterable<number> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false as const, value: 1 }),
          return: async () => {
            returns++;
            return { done: true as const, value: undefined };
          },
        }),
      };

      const output = pipe(input, operator);
      for await (const value of output) void value;
      await disposeAsync(output);

      expect(returns).withContext(name).toBe(1);
    }
  });

  for (const [name, aggregate] of Object.entries({ every, some, none })) {
    it(`${name}() closes the source on async predicate rejection`, async () => {
      const error = new Error('predicate failed');
      const finalized = jasmine.createSpy('finalized');
      const stream = pipe(
        trackingSource([1, 2, 3], finalized),
        aggregate(async () => { throw error; }),
      );

      await expectAsync(collect(stream)).toBeRejectedWith(jasmine.is(error));
      expect(finalized).toHaveBeenCalledTimes(1);
    });
  }
});
