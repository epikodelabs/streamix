import { sleep, startupFailureSources } from './helpers/operator';
import { atom, flow, from, race, type Writable, iterate } from '@epikodelabs/streamix';

const delay = (ms = 10) => new Promise<void>(r => setTimeout(r, ms));

describe('race', () => {
  it('race delivers the winner without waiting for loser teardown', async () => {
    async function* fast() {
      yield 'fast';
    }
    async function* slow() {
      await sleep(300);
      yield 'slow';
    }

    const started = Date.now();
    const values: string[] = [];
    for await (const value of iterate(race(fast(), slow()) as AsyncIterable<string>)) {
      values.push(value);
      break;
    }
    const elapsed = Date.now() - started;

    expect(values).toEqual(['fast']);
    // The unfixed implementation blocked the winner behind the loser's
    // in-flight 300ms pull before delivering the first value.
    expect(elapsed).toBeLessThan(150);
  });

  it('should complete without emitting when called with no streams', async () => {
    const results: unknown[] = [];

    race().subscribe(v => { if (v !== undefined) results.push(v); });
    await delay(50);

    expect(results).toEqual([]);
  });

  it('should only emit values from the winning stream', async () => {
    const stream1: Writable = atom<number>();
    const stream2: Writable = atom<number>();
    const results: number[] = [];

    (race(stream1, stream2) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    stream1.next(1);
    stream1.next(2);
    stream2.next(3);

    await delay();

    expect(results).toEqual([1, 2]);
  });

  it('should emit the first value from the winning stream', async () => {
    const stream1: Writable = atom<number>();
    const stream2: Writable = atom<number>();
    const results: number[] = [];

    (race(stream1, stream2) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    stream1.next(1);
    stream2.next(2);

    await delay();

    expect(results).toEqual([1]);
  });

  it('should retain its final value when the winning stream completes', async () => {
    const stream1 = atom<number>();
    const stream2 = atom<number>();
    const results: number[] = [];
    const result = race<[number, number]>(stream1, stream2);
    const unsubscribe = result.subscribe(v => results.push(v));
    try {
      stream1.next(1);
      stream1.dispose();
      stream2.next(2);
      await delay();

      expect(results).toEqual([1]);
      expect(unsubscribe.unsubscribed).toBeFalse();
      expect(result.disposed).toBeFalse();
      expect(result.value).toBe(1);
      await unsubscribe();
      expect(result.disposed).toBeFalse();
    } finally {
      await unsubscribe();
      result.dispose();
      stream1.dispose();
      stream2.dispose();
    }
  });

  it('should not crash when the winning stream errors', async () => {
    const stream1: Writable = atom<number>();
    const stream2: Writable = atom<number>();
    const results: number[] = [];

    (race(stream1, stream2) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    stream1.next(1);
    stream1.fail(new Error('test error'));
    stream2.next(2);

    await delay();

    expect(results).toEqual([1]);
  });

  it('should handle multiple streams correctly', async () => {
    const stream1 = atom<number>();
    const stream2 = atom<number>();
    const stream3 = atom<number>();
    const results: number[] = [];
    const result = race<[number, number, number]>(stream1, stream2, stream3);
    const unsubscribe = result.subscribe(v => results.push(v));
    try {
      stream1.next(1);
      stream2.next(2);
      stream3.next(4);
      stream1.dispose();
      stream2.dispose();
      stream3.dispose();
      await delay();

      expect(results).toEqual([1]);
      expect(unsubscribe.unsubscribed).toBeFalse();
      expect(result.disposed).toBeFalse();
      expect(result.value).toBe(1);
    } finally {
      await unsubscribe();
      result.dispose();
      stream1.dispose();
      stream2.dispose();
      stream3.dispose();
    }
  });

  it('should work with streams that emit after a delay', async () => {
    const stream1 = flow<number>( async function* () {
      await delay(10);
      yield 1;
      yield 2;
    });

    const stream2 = flow<number>( async function* () {
      await delay(5);
      yield 3;
      yield 4;
    });

    const results: number[] = [];
    const unsubscribe = (race(stream1, stream2) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    await delay(100);
    unsubscribe();

    expect(results).toEqual([3, 4]);
  });

  it('should retain its final value when the winner completes after a delay', async () => {
    const stream1 = flow<number>(async function* () {
      await delay(100);
      yield 1;
    });
    const stream2 = flow<number>(async function* () {
      await delay(50);
      yield 3;
    });
    const results: number[] = [];
    const result = race<[number, number]>(stream1, stream2);
    const unsubscribe = result.subscribe(v => results.push(v));
    try {
      await delay(150);
      expect(results).toEqual([3]);
      expect(unsubscribe.unsubscribed).toBeFalse();
      expect(result.disposed).toBeFalse();
      expect(result.value).toBe(3);
    } finally {
      await unsubscribe();
      result.dispose();
      stream1.dispose();
      stream2.dispose();
    }
  });

  it('should emit nothing if the winning stream completes immediately (and cancel losers)', async () => {
    let cancelled = false;
    let returnCalls = 0;

    const losing = flow<number>( async function* () {
      await delay(50);
      yield 123;
    });

    const originalAsyncIterator = (losing as any)[Symbol.asyncIterator].bind(losing);
    (losing as any)[Symbol.asyncIterator] = () => {
      const it = originalAsyncIterator();
      const originalReturn = it.return?.bind(it);
      if (originalReturn) {
        it.return = (...args: any[]) => {
          returnCalls += 1;
          cancelled = true;
          return originalReturn(...args);
        };
      }
      return it;
    };

    const results: number[] = [];

    (race(from([] as number[]), losing) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    await delay(50);

    expect(results).toEqual([]);

    await delay(0);
    expect(cancelled).toBe(true);
    expect(returnCalls).toBeGreaterThanOrEqual(1);
  });

  it('supports promise inputs', async () => {
    const results: number[] = [];

    (race(Promise.resolve(1), Promise.resolve(2)) as Writable<number | undefined>).subscribe(v => { if (v !== undefined) results.push(v); });

    await delay();

    expect(results.length).toBe(1);
    expect([1, 2]).toContain(results[0]);
  });

  it('closes iterators opened before a startup failure', async () => {
    const { state, first, second } = startupFailureSources();
    const pending = (async () => {
      for await (const _ of iterate(race(first, second))) void _;
    })();

    await expectAsync(pending).toBeRejectedWithError('startup boom');
    expect(state.closed).toBe(1);
  });
});
