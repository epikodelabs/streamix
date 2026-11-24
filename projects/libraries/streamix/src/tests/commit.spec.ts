import { commit, flow, iterate } from '@epikodelabs/streamix';

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe("commit", () => {
  it('cancels backoff without starting another attempt', async () => {
    const entered = Promise.withResolvers<void>();
    const factory = jasmine.createSpy('attempt').and.callFake(() => {
      entered.resolve();
      throw new Error('retry');
    });
    const result = commit(factory, 2, 100);
    const iterator = result[Symbol.asyncIterator]();
    const pending = iterator.next();
    void pending.catch(() => {});
    await entered.promise;
    await result.dispose();
    expect(factory).toHaveBeenCalledTimes(1);
    expect((await pending).done).toBeTrue();
  });

  it("should discard values from a failed attempt and emit the successful retry", async () => {
    let attempt = 0;
    const factory = jasmine.createSpy("factory").and.callFake(() => {
      attempt++;
      return flow<number>(async function* () {
        if (attempt === 1) {
          yield 1;
          yield 2;
          throw new Error("retry me");
        }

        yield 3;
        yield 4;
      });
    });

    const values: number[] = [];
    for await (const value of iterate(commit(factory, 1, 0))) {
      if (value !== undefined) values.push(value);
    }

    expect(factory).toHaveBeenCalledTimes(2);
    expect(values).toEqual([3, 4]);
  });

  it("should not emit buffered values before a delayed retry commits", async () => {
    let attempt = 0;

    const factory = jasmine.createSpy("factory").and.callFake(() => {
      attempt++;
      return flow<number>(async function* () {
        if (attempt === 1) {
          yield 1;
          throw new Error("fail once");
        }

        yield 2;
      });
    });

    const values: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(commit(factory, 1, 50))) {
        if (value !== undefined) values.push(value);
      }
    })();

    await sleep(25);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(values).toEqual([]);

    await finished;

    expect(factory).toHaveBeenCalledTimes(2);
    expect(values).toEqual([2]);
  });

  it("should support plain values and promised results from the factory", async () => {
    const plainValues: number[] = [];
    for await (const value of iterate(commit(() => 5, 0, 0))) {
      if (value !== undefined) plainValues.push(value);
    }

    const promisedValues: number[] = [];
    for await (const value of iterate(commit(() => Promise.resolve(7), 0, 0))) {
      if (value !== undefined) promisedValues.push(value);
    }

    expect(plainValues).toEqual([5]);
    expect(promisedValues).toEqual([7]);
  });

  it("should retry when the factory throws before producing a source", async () => {
    let attempt = 0;
    const values: number[] = [];

    for await (const value of iterate(commit(() => {
      attempt++;
      if (attempt < 3) {
        throw new Error(`factory fail ${attempt}`);
      }
      return [attempt];
    }, 2, 0))) {
      if (value !== undefined) values.push(value);
    }

    expect(attempt).toBe(3);
    expect(values).toEqual([3]);
  });

  it("should surface the last error after exhausting retries without emitting buffered values", async () => {
    let attempt = 0;
    const factory = jasmine.createSpy("factory").and.callFake(() =>
      flow<number>(async function* () {
        attempt++;
        yield attempt;
        throw new Error(`fail ${attempt}`);
      })
    );

    const values: number[] = [];
    const reader = (async () => {
      for await (const value of iterate(commit(factory, 2, 0))) {
        if (value !== undefined) values.push(value);
      }
    })();

    await expectAsync(reader).toBeRejectedWithError("fail 3");
    expect(factory).toHaveBeenCalledTimes(3);
    expect(values).toEqual([]);
  });

  it("should not emit a partial batch when unsubscribed mid-attempt", async () => {
    let iterationCount = 0;
    const values: number[] = [];

    const atom = commit(
      () =>
        flow<number>(async function* (signal) {
          while (!signal?.aborted) {
            iterationCount++;
            yield iterationCount;
            await sleep(10);
          }
        }),
      0,
      0
    );

    const unsubscribe = atom.subscribe(v => { if (v !== undefined) values.push(v); });

    await sleep(35);
    unsubscribe();
    await sleep(20);

    expect(iterationCount).toBeGreaterThan(0);
    expect(values).toEqual([]);
  });
});
