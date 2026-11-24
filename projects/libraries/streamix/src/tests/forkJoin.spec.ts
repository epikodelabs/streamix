import { collect, startupFailureSources } from './helpers/operator';
import { atom, forkJoin, from, iterate } from '@epikodelabs/streamix';

const delay = (ms = 10) => new Promise<void>(r => setTimeout(r, ms));

describe('forkJoin', () => {
  it('does not emit partial results when disposed before all sources complete', async () => {
    const started = Promise.withResolvers<void>();
    const upstream: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => ({
        next() {
          started.resolve();
          return new Promise(() => {});
        },
      }),
    };
    const joined = forkJoin(from([1]), upstream);
    const result = collect(joined);
    await started.promise;
    await joined.dispose();
    expect(await result).toEqual([]);
  });
  it('forkJoin with no sources completes without emitting', async () => {
    expect(await collect(iterate(forkJoin()))).toEqual([]);
    expect(await collect(iterate(forkJoin([])))).toEqual([]);
  });

  it('should emit last values from all sources', async () => {
    const results: any[] = [];

    forkJoin(from([1, 2, 3]), from(['a', 'b']), from([true, false, true])).subscribe(v => { if (v !== undefined) results.push(v); });
    await delay();

    expect(results).toEqual([[3, 'b', true]]);
  });

  it('should error when a source completes without emission', async () => {
    let caught: any;

    try {
      for await (const v of iterate(forkJoin(from([] as number[]), from([1])))) {
        fail(`unexpected value ${v}`);
      }
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(Error);
  });

  it('cancels the remaining inputs when one completes without a value', async () => {
    const live = atom<number>();
    const empty = atom<number>();
    const pending = (async () => {
      for await (const _ of iterate(forkJoin(live, empty))) void _;
    })();

    live.next(1);
    empty.dispose();

    await expectAsync(pending).toBeRejectedWithError(/completed without emitting any value/);
    expect(live.subscriberCount).toBe(0);
    await live.dispose();
  });

  it('cancels the remaining inputs when one fails', async () => {
    const live = atom<number>();
    const failing = atom<number>();
    const pending = (async () => {
      for await (const _ of iterate(forkJoin(live, failing))) void _;
    })();

    live.next(1);
    failing.fail(new Error('source failed'));

    await expectAsync(pending).toBeRejectedWithError('source failed');
    expect(live.subscriberCount).toBe(0);
    await live.dispose();
    await failing.dispose();
  });

  it('should accept array of streams', async () => {
    const a$ = atom<number>();
    const b$ = atom<string>();

    const results: any[] = [];
    forkJoin(a$, b$).subscribe(v => { if (v !== undefined) results.push(v); });

    a$.next(10);
    b$.next('x');
    a$.next(20);
    b$.next('y');
    a$.dispose();
    b$.dispose();

    await delay();

    expect(results).toEqual([[20, 'y']]);
  });

  it('should accept a single stream argument', async () => {
    const results: any[] = [];

    forkJoin(from([1, 2, 3])).subscribe(v => { if (v !== undefined) results.push(v); });
    await delay();

    expect(results).toEqual([[3]]);
  });

  it('should accept a single array argument containing streams', async () => {
    const results: any[] = [];

    forkJoin([from([1, 2]), from(['a']), from([true, false])]).subscribe(v => { if (v !== undefined) results.push(v); });
    await delay();

    expect(results).toEqual([[2, 'a', false]]);
  });

  it('should accept streams inside an array as promises', async () => {
    const results: any[] = [];

    forkJoin([Promise.resolve(from([1])), Promise.resolve(from(['x']))]).subscribe(v => { if (v !== undefined) results.push(v); });
    await delay();

    expect(results).toEqual([[1, 'x']]);
  });

  it('closes iterators opened before a startup failure', async () => {
    const { state, first, second } = startupFailureSources();
    const pending = (async () => {
      for await (const _ of iterate(forkJoin(first, second))) void _;
    })();

    await expectAsync(pending).toBeRejectedWithError('startup boom');
    expect(state.closed).toBe(1);
  });
});
