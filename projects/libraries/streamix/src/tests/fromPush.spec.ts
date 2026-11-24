import { DONE, fromPush, type PushSink } from '@epikodelabs/streamix';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('fromPush()', () => {
  it('awaits cleanup returned after synchronous producer completion', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleanup = jasmine.createSpy('cleanup').and.callFake(async () => {
      started.resolve();
      await release.promise;
    });
    const source = fromPush<number>(sink => {
      sink.complete();
      return cleanup;
    });
    source.subscribe();

    let settled = false;
    const teardown = source.dispose();
    void Promise.resolve(teardown).then(() => { settled = true; });
    expect(source.dispose()).toBe(teardown);
    await started.promise;
    expect(settled).toBeFalse();

    release.resolve();
    await teardown;
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('drains blocked producers before completing a backpressured session', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 1 });
    const iterator = source[Symbol.asyncIterator]();
    await sink.next(1);
    await sink.next(2);
    const blocked = [sink.next(3), sink.next(4)];
    sink.complete();
    // Producers already blocked on a full buffer are admitted and delivered;
    // a push after complete() resolves but is not delivered.
    await sink.next(99);
    const values: number[] = [];
    for (let item = await iterator.next(); !item.done; item = await iterator.next()) values.push(item.value);
    await Promise.all(blocked);
    expect(values).toEqual([1, 2, 3, 4]);
    expect(source.value).toBe(4);
    source.dispose();
  });

  it('coalesces the newest session value while retaining its pending prefix in analog mode', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 3, mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([1, 2, 3, 4, 5].map(value => sink.next(value)));
    sink.complete();
    // capacity 3 retains the pending prefix (1, 2) and coalesces the burst
    // tail into the newest pending value (5).
    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.next()).toEqual({ value: 2, done: false });
    expect(await iterator.next()).toEqual({ value: 5, done: false });
    expect(await iterator.next()).toEqual(DONE);
    source.dispose();
  });

  it('coalesces the newest iterator value across separate analog deliveries', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 3, mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    for (const value of [1, 2, 3, 4, 5]) await sink.next(value);
    sink.complete();
    // Same retain-prefix/coalesce-newest trace when each push settles before
    // the next one, not just for a synchronous burst.
    expect(await iterator.next()).toEqual({ value: 1, done: false });
    expect(await iterator.next()).toEqual({ value: 2, done: false });
    expect(await iterator.next()).toEqual({ value: 5, done: false });
    expect(await iterator.next()).toEqual(DONE);
    source.dispose();
  });

  it('lazily shares one producer and disconnects on the last consumer', async () => {
    const cleanups: number[] = [];
    let starts = 0;
    let sink!: PushSink<number>;
    let signal!: AbortSignal;
    const source = fromPush<number>((nextSink, nextSignal) => {
      sink = nextSink;
      signal = nextSignal;
      starts++;
      return () => { cleanups.push(starts); };
    }, { name: 'numbers' });

    expect(starts).toBe(0);
    expect(source.name).toBe('numbers');
    const a: number[] = [];
    const b: number[] = [];
    const first = source.subscribe(value => a.push(value));
    const second = source.subscribe(value => b.push(value));
    expect(starts).toBe(1);
    expect(source.subscriberCount).toBe(2);

    await sink.next(1);
    expect(a).toEqual([1]);
    expect(b).toEqual([1]);
    await first();
    expect(cleanups).toEqual([]);
    await second();
    expect(cleanups).toEqual([1]);
    expect(signal.aborted).toBeTrue();

    const third = source.subscribe();
    expect(starts).toBe(2);
    await third();
    source.dispose();
  });

  it('replays the latest snapshot and serializes async callbacks', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; });
    const order: string[] = [];
    let finished = 0;
    let markFinished!: () => void;
    const allFinished = new Promise<void>(resolve => { markFinished = resolve; });
    const first = source.subscribe(async value => {
      order.push(`start ${value}`);
      await tick();
      order.push(`end ${value}`);
      if (++finished === 2) markFinished();
    });
    await Promise.all([sink.next(1), sink.next(2)]);
    await allFinished;
    expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);

    const replay: Array<[number, number]> = [];
    let markReplayed!: () => void;
    const replayed = new Promise<void>(resolve => { markReplayed = resolve; });
    const second = source.subscribe((current, previous) => {
      replay.push([current, previous]);
      if (replay.length === 2) markReplayed();
    });
    expect(replay).toEqual([[2, 1]]);
    expect(source.value).toBe(2);
    await sink.next(3);
    await replayed;
    expect(replay).toEqual([[2, 1], [3, 2]]);
    await first();
    await second();
    source.dispose();
  });

  it('resolves a pending pull when the iterator is returned', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; });
    void sink;
    const iterator = source[Symbol.asyncIterator]();
    const pending = iterator.next();
    await iterator.return?.();
    expect(await pending).toEqual(DONE);
    await source.dispose();
  });

  it('drains accepted events before completing', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; });
    const iterator = source[Symbol.asyncIterator]();
    const first = sink.next(10);
    const second = sink.next(20);
    sink.complete();
    await Promise.all([first, second]);

    expect(await iterator.next()).toEqual({ done: false, value: 10 });
    expect(await iterator.next()).toEqual({ done: false, value: 20 });
    expect(await iterator.next()).toEqual(DONE);
    expect(source.value).toBe(20);
    await iterator.return?.();
    source.dispose();
  });

  it('propagates errors and cancels the producer', async () => {
    let sink!: PushSink<number>;
    let signal!: AbortSignal;
    const source = fromPush<number>((s, controllerSignal) => {
      sink = s;
      signal = controllerSignal;
    });
    const errors: Error[] = [];
    const unsubscribeError = source.onError(error => errors.push(error));
    const iterator = source[Symbol.asyncIterator]();
    const pending = iterator.next();
    const assertion = expectAsync(pending).toBeRejectedWithError('failed');
    sink.error('failed');
    await assertion;
    expect(errors.length).toBe(1);
    expect(errors[0].message).toBe('failed');
    expect(signal.aborted).toBeTrue();
    await iterator.return?.();
    await unsubscribeError();
    source.dispose();
  });

  it('resolves next() once the value is buffered, without waiting for async subscribers', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 2 });
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const subscription = source.subscribe(async () => {
      markStarted();
      await new Promise<void>(resolve => { release = resolve; });
    });

    let resolved = false;
    const pushed = sink.next(1).then(() => { resolved = true; });
    await started;
    expect(resolved).toBeTrue();

    release();
    await pushed;
    await subscription();
    source.dispose();
  });

  it('applies backpressure only when the bounded buffer is full', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 1 });
    const iterator = source[Symbol.asyncIterator]();
    await sink.next(1);
    // Admission, not delivery: this resolves without waiting for the consumer.
    await sink.next(2);

    let thirdResolved = false;
    const third = sink.next(3).then(() => { thirdResolved = true; });
    await tick();
    expect(thirdResolved).toBeFalse();

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await third;
    expect(await iterator.next()).toEqual({ done: false, value: 2 });
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    await iterator.return?.();
    source.dispose();
  });

  it('keeps only the latest unread event in analog mode', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([sink.next(1), sink.next(2), sink.next(3)]);
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    await iterator.return?.();
    source.dispose();
  });

  it('releases an asynchronous connector even after unsubscribe', async () => {
    let release!: (cleanup: () => void) => void;
    let cleanups = 0;
    const source = fromPush<number>(() => new Promise<void | (() => void)>(resolve => { release = resolve; }));
    const subscription = source.subscribe();
    const stopped = subscription();
    release(() => { cleanups++; });
    await stopped;
    expect(cleanups).toBe(1);
    source.dispose();
  });

  it('isolates sessions so an old callback cannot inject into a new connection', async () => {
    const sinks: PushSink<number>[] = [];
    const source = fromPush<number>(sink => { sinks.push(sink); });
    const first = source.subscribe();
    await first();
    const events: number[] = [];
    const second = source.subscribe(value => events.push(value));
    await sinks[0].next(999);
    await sinks[1].next(3);
    expect(events).toEqual([3]);
    await second();
    source.dispose();
  });

  it('validates capacity and fails on explicit overflow policy', async () => {
    expect(() => fromPush(() => {}, { capacity: 0 })).toThrowError(RangeError);
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 1, overflow: 'error' });
    const errors: Error[] = [];
    const sub = source.subscribe(async () => { await tick(); });
    const errSub = source.onError(error => errors.push(error));
    const first = sink.next(1);
    const second = sink.next(2);
    const third = sink.next(3);
    await Promise.all([first, second, third]);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain('capacity');
    await sub();
    await errSub();
    source.dispose();
  });

  it('pulls directly from the bounded buffer when prefetch is disabled', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 2, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await sink.next(1);
    await sink.next(2);

    // No per-iterator prefetch queue: the third admission is backpressured
    // until a pull frees a buffer slot.
    let thirdResolved = false;
    const third = sink.next(3).then(() => { thirdResolved = true; });
    await tick();
    expect(thirdResolved).toBeFalse();

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await third;
    // The atom advances on pull, not on admission, in pull mode.
    expect(source.value).toBe(1);
    expect(await iterator.next()).toEqual({ done: false, value: 2 });
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    await iterator.return?.();
    source.dispose();
  });

  it('paces a sequential producer at the admission rate', async () => {
    let sink!: PushSink<number>;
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
    // Capacity one: only the admitted value releases the producer; its second
    // push is blocked, so the producer cannot run ahead without a read.
    expect(produced).toEqual([1]);
    expect(completed).toBeFalse();

    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await tick();
    expect(produced).toEqual([1, 2]);
    expect(completed).toBeFalse();

    expect(await iterator.next()).toEqual({ done: false, value: 2 });
    await producer;
    expect(completed).toBeTrue();
    expect(produced).toEqual([1, 2, 3]);

    sink.complete();
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    expect(await iterator.next()).toEqual(DONE);
    source.dispose();
  });

  it('admits blocked producers as a pull-mode consumer drains', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await sink.next(1);
    let secondResolved = false;
    const second = sink.next(2).then(() => { secondResolved = true; });
    let thirdResolved = false;
    const third = sink.next(3).then(() => { thirdResolved = true; });
    await tick();
    expect(secondResolved).toBeFalse();

    sink.complete();
    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await second;
    expect(thirdResolved).toBeFalse();
    expect(await iterator.next()).toEqual({ done: false, value: 2 });
    await third;
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    expect(await iterator.next()).toEqual(DONE);
    source.dispose();
  });

  it('coalesces analog values in the admission buffer without prefetching', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { mode: 'analog', capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([sink.next(1), sink.next(2), sink.next(3)]);
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    expect(source.value).toBe(3);
    await iterator.return?.();
    source.dispose();
  });

  it('notifies subscribers when a pull-mode iterator takes a value', async () => {
    let sink!: PushSink<number>;
    const source = fromPush<number>(s => { sink = s; }, { capacity: 2, prefetch: false });
    const seen: number[] = [];
    const subscription = source.subscribe(value => { seen.push(value); });
    const iterator = source[Symbol.asyncIterator]();
    await sink.next(1);
    await tick();
    // No iterator pull yet, so the accepted value stays in the buffer and the
    // subscriber has not seen it.
    expect(seen).toEqual([]);
    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    expect(seen).toEqual([1]);
    await subscription();
    await iterator.return?.();
    source.dispose();
  });

  it('validates the prefetch option', () => {
    expect(() => fromPush(() => {}, { prefetch: 'yes' as never })).toThrowError(TypeError);
  });
});
