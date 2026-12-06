import { DONE, NEXT, fromPush, pushChannel } from '@epikodelabs/streamix';
import * as publicApi from '@epikodelabs/streamix';

import { __streamixConnectChannel } from '../lib/primitives/push-channel-source';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('pushChannel unified contract', () => {
  it('drains a bounded channel including producers blocked before completion', async () => {
    const channel = pushChannel<number>({ capacity: 1 });
    await channel.push(1);
    let admitted = false;
    const blocked = Promise.resolve(channel.push(2)).then(() => { admitted = true; });
    await Promise.resolve();
    expect(admitted).toBeFalse();
    channel.complete();
    expect(await channel.next()).toEqual(NEXT(1));
    await blocked;
    expect(await channel.next()).toEqual(NEXT(2));
    expect(await channel.next()).toEqual(DONE);
  });

  it('releases blocked producers and discards the backlog on cancellation', async () => {
    const channel = pushChannel<number>({ capacity: 1 });
    channel.push(1);
    const blocked = channel.push(2);
    await channel.return();
    await blocked;
    expect(channel.length).toBe(0);
    expect(await channel.next()).toEqual(DONE);
  });

  it('retains result identity across sync and async pulls', async () => {
    const channel = pushChannel<number>();
    channel.push(1);
    const snapshot = channel.snapshotBufferedValues();
    channel.push(2);
    const first = await channel.next();
    const second = channel.pollSync();
    expect(snapshot.has(first as IteratorYieldResult<number>)).toBeTrue();
    expect(second.status).toBe('available');
    if (second.status === 'available') {
      expect(snapshot.has(second.result as IteratorYieldResult<number>)).toBeFalse();
    }
    await channel.return();
  });

  it('uses an unbounded growing ring when capacity is omitted', async () => {
    const channel = pushChannel<number>();
    for (let i = 0; i < 100; i++) channel.push(i);
    channel.complete();
    const actual: number[] = [];
    for await (const value of channel) actual.push(value);
    expect(actual).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it('does not let a terminated connection publish into a replacement session', async () => {
    const producers: Array<{ push(value: number): Promise<void> }> = [];
    const source = __streamixConnectChannel<number>(producer => { producers.push(producer); });
    const a = source[Symbol.asyncIterator]();
    await a.return?.();
    const b = source[Symbol.asyncIterator]();
    const read = b.next();
    await Promise.resolve();
    await producers[0].push(1);
    await producers[1].push(2);
    expect(await read).toEqual(NEXT(2));
    await b.return?.();
  });

  it('keeps the legacy adapters available for compatibility with the 3.0.12 package surface', () => {
    // This maintenance line retains the pre-push-channel API so existing
    // consumers keep compiling while the new channel primitives are adopted.
    for (const name of ['cyclicBuffer', 'createAsyncIterator', 'createAsyncPushable', 'fromPush']) {
      expect(name in publicApi).toBeTrue();
    }
    expect('createPushChannel' in publicApi).toBeFalse();
  });

  it('rejects obsolete connection and registration forms at runtime', () => {
    expect(() => pushChannel((() => {}) as never)).toThrowError(TypeError);
    expect(() => pushChannel({ register: () => {} } as never)).toThrowError(TypeError);
  });

  it('paces a cooperative fromPush producer at admission, not at a blocked-queue cap', async () => {
    let sink!: { next(value: number): Promise<void>; complete(): void };
    const source = fromPush<number>(s => { sink = s; }, { capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    const produced: number[] = [];
    let completed = false;
    const producer = (async () => {
      for (let value = 1; value <= 3; value += 1) {
        await sink.next(value);
        produced.push(value);
      }
      completed = true;
    })();

    await tick();
    // One admitted value plus at most one pending push: the producer is paced
    // by admission, so the blocked queue cannot grow for a sequential source.
    expect(produced).toEqual([1]);
    expect(completed).toBeFalse();

    expect(await iterator.next()).toEqual(NEXT(1));
    await tick();
    expect(produced).toEqual([1, 2]);
    expect(completed).toBeFalse();

    expect(await iterator.next()).toEqual(NEXT(2));
    await producer;
    expect(completed).toBeTrue();
    expect(produced).toEqual([1, 2, 3]);

    sink.complete();
    expect(await iterator.next()).toEqual(NEXT(3));
    expect(await iterator.next()).toEqual(DONE);
    await iterator.return?.();
    await source.dispose();
  });
});
