import {flow, from, iterate, merge} from '@epikodelabs/streamix';
import { startupFailureSources } from './helpers/operator';

const delay = (ms = 10) => new Promise<void>(r => setTimeout(r, ms));

describe('merge', () => {
  it('should merge values from multiple sources', async () => {
    const sources = [
      from(['source1_value1', 'source1_value2']),
      from(['source2_value1', 'source2_value2']),
    ];

    const atom = merge(...sources);

    const emittedValues: string[] = [];
    atom.subscribe(v => { if (v !== undefined) emittedValues.push(v); });
    await delay();

    expect(emittedValues.sort()).toEqual([
      'source1_value1',
      'source1_value2',
      'source2_value1',
      'source2_value2',
    ]);
  });

  it('should emit values from all sources', async () => {
    const sources = [
      from(['source1_value1', 'source1_value2']),
      from(['source2_value1', 'source2_value2']),
    ];

    const atom = merge(...sources);

    let subscriptionCalls = 0;
    atom.subscribe(() => subscriptionCalls++);
    await delay();

    expect(subscriptionCalls).toBe(4);
  });

  it('should merge promise-based sources and resolve arrays', async () => {
    const sources = [
      from(['stream-value']),
      Promise.resolve('promise-value'),
    ];

    const atom = merge(...sources);
    const emitted: string[] = [];

    atom.subscribe(v => { if (v !== undefined) emitted.push(v); });
    await delay();

    expect(emitted.sort()).toEqual(['promise-value', 'stream-value']);
  });

  it('should propagate errors from rejected sources', async () => {
    const badSource = flow(async function* () {
      throw new Error('boom');
    });

    const atom = merge(badSource, from([1]));

    let caught: any;
    try {
      for await (const v of iterate(atom)) {
        void v;
      }
    } catch (e) {
      caught = e;
    }

    expect(caught.message).toBe('boom');
  });

  it('should emit ready values without waiting for every source to emit first', async () => {
    const never: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<IteratorResult<number>>(() => {}),
          return: async () => ({ done: true, value: undefined as any }),
        };
      }
    };
    const iterator = iterate(merge(never, from([1])))[Symbol.asyncIterator]();

    const first = await Promise.race([
      iterator.next(),
      delay(50).then(() => ({ done: true as const, value: -1 }))
    ]);

    void iterator.return?.();

    expect(first.done).toBeFalse();
    expect(first.value).toBe(1);
  });

  it('completes after all sources finish and interleaves ready synchronous sources', async () => {
    const values: number[] = [];
    for await (const value of merge(from([1, 2]), from([3]), from([4]))) {
      values.push(value);
    }
    expect(values).toEqual([1, 3, 4, 2]);
  });

  it('returns a stalled input when the merged flow is disposed', async () => {
    let pulled!: () => void;
    let closed!: () => void;
    const started = new Promise<void>(resolve => { pulled = resolve; });
    const returned = new Promise<void>(resolve => { closed = resolve; });
    const stalled: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulled();
          return new Promise<IteratorResult<number>>(() => {});
        },
        return: async () => {
          closed();
          return { done: true, value: undefined };
        },
      }),
    };
    const merged = merge(stalled);
    const stop = merged.subscribe();
    try {
      await started;
      merged.dispose();
      const result = await Promise.race([returned.then(() => 'closed'), delay(100).then(() => 'pending')]);
      expect(result).toBe('closed');
    } finally {
      stop();
      merged.dispose();
    }
  });

  it('delivers an input error even while another input is stalled in teardown', async () => {
    const stalled: AsyncIterable<number> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<number>>(() => {}),
        return: () => new Promise<IteratorResult<number>>(() => {}),
      }),
    };
    const failure = new Error('input failed');
    const merged = merge(stalled, flow<number>(async function* () { throw failure; }));
    const iterator = merged[Symbol.asyncIterator]();
    try {
      const result = await Promise.race([
        iterator.next().catch(error => error),
        delay(100).then(() => 'pending'),
      ]);
      expect(result).toBe(failure);
    } finally {
      merged.dispose();
    }
  });

  it('should emit nothing immediately when no sources are provided', async () => {
    const atom = merge();
    const emitted: any[] = [];

    atom.subscribe(v => { if (v !== undefined) emitted.push(v); });
    await delay();

    expect(emitted).toEqual([]);
  });

  it('cleans up underlying iterators when the consumer stops early', async () => {
    const cleanupCalls: number[] = [];

    const makeSource = (id: number) =>
      flow(async function* () {
        try {
          while (true) {
            yield id;
          }
        } finally {
          cleanupCalls.push(id);
        }
      });

    const merged = merge(makeSource(1), makeSource(2));
    const iterator = iterate(merged)[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.done).toBeFalse();

    await iterator.return!(undefined);
    await delay(20);

    expect(cleanupCalls).toContain(1);
    expect(cleanupCalls).toContain(2);
  });

  it('closes iterators opened before a startup failure', async () => {
    const { state, first, second } = startupFailureSources();
    const pending = (async () => {
      for await (const _ of iterate(merge(first, second))) void _;
    })();

    await expectAsync(pending).toBeRejectedWithError('startup boom');
    expect(state.closed).toBe(1);
  });
});
