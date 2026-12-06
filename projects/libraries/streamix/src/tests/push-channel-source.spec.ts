import { DONE, NEXT, transaction } from '@epikodelabs/streamix';
import { __streamixConnectChannel, type PushSink } from '../lib/primitives/push-channel-source';
import type { StreamixSource } from '../lib/utils/source-protocol';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('__streamixConnectChannel()', () => {
  it('does not replay a cached value after explicit disposal', async () => {
    const delivered = Promise.withResolvers<void>();
    const source = __streamixConnectChannel<number>(sink => { void sink.push(1); });
    source.subscribe(() => { delivered.resolve(); });
    await delivered.promise;
    await source.dispose();
    const callback = jasmine.createSpy('callback');
    source.subscribe(callback);
    expect(callback).not.toHaveBeenCalled();
  });

  it('surfaces a cleanup rejection on natural completion when requested', async () => {
    const failure = new Error('cleanup failed');
    const source = __streamixConnectChannel<number>(sink => {
      sink.complete();
      return async () => { throw failure; };
    }, { reportCleanupErrors: true });
    const iterator = source[Symbol.asyncIterator]();
    await expectAsync(iterator.next()).toBeRejectedWith(failure);
    await expectAsync(Promise.resolve(source.dispose())).toBeRejectedWith(failure);
  });

  it('reports the stored failure once to an iterator opened after failure', async () => {
    const failure = new Error('producer failed');
    const source = __streamixConnectChannel<number>(sink => { sink.fail(failure); });
    source.subscribe();
    try {
      const iterator = source[Symbol.asyncIterator]();
      await expectAsync(iterator.next()).toBeRejectedWith(failure);
      expect(await iterator.next()).toEqual(DONE);
    } finally {
      await source.dispose();
    }
  });
  it('awaits cleanup returned after synchronous producer completion', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleanup = jasmine.createSpy('cleanup').and.callFake(async () => {
      started.resolve();
      await release.promise;
    });
    const source = __streamixConnectChannel<number>(sink => {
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

  it('replays the in-flight value once to a subscriber added during delivery', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(next => { sink = next; });
    const calls: string[] = [];
    const delivered = Promise.withResolvers<void>();
    source.subscribe(value => {
      calls.push('A' + value);
      if (value === 1) source.subscribe(current => { calls.push('C' + current); });
    });
    source.subscribe(value => { calls.push('B' + value); delivered.resolve(); });

    try {
      await sink.push(1);
      await delivered.promise;
      expect(calls).toEqual(['A1', 'C1', 'B1']);
    } finally {
      await source.dispose();
    }
  });

  it('replays a real previous undefined after a later emission or completion', async () => {
    let sink!: PushSink<string | undefined>;
    const source = __streamixConnectChannel<string | undefined>(next => { sink = next; });
    const iterator = source[Symbol.asyncIterator]();

    try {
      await sink.push(undefined);
      expect(await iterator.next()).toEqual({ value: undefined, done: false });
      await sink.push('ready');
      expect(await iterator.next()).toEqual({ value: 'ready', done: false });
      const live = jasmine.createSpy('live replay');
      source.subscribe(live);
      expect(live).toHaveBeenCalledOnceWith('ready', undefined);

      sink.complete();
      expect((await iterator.next()).done).toBeTrue();
      const complete = jasmine.createSpy('completion replay');
      source.subscribe(complete);
      expect(complete).toHaveBeenCalledOnceWith('ready', undefined);
    } finally {
      await source.dispose();
    }
  });

  for (const prefetch of [true, false]) {
    it(`releases a blocked producer while a subscriber is still pending (prefetch ${prefetch})`, async () => {
      let sink!: PushSink<number>;
      const callbackStarted = Promise.withResolvers<void>();
      const releaseCallback = Promise.withResolvers<void>();
      const cleanup = jasmine.createSpy('cleanup');
      const source = __streamixConnectChannel<number>(next => { sink = next; return cleanup; }, { capacity: 1, prefetch });
      const iterator = source[Symbol.asyncIterator]();
      source.subscribe(() => { callbackStarted.resolve(); return releaseCallback.promise; });

      try {
        const first = iterator.next();
        await sink.push(1);
        await first;
        await callbackStarted.promise;
        await sink.push(2);
        let admitted = false;
        const blocked = sink.push(3).then(() => { admitted = true; });
        await Promise.resolve();
        expect(admitted).toBeFalse();

        await source.dispose();
        await blocked;
        expect(cleanup).toHaveBeenCalledTimes(1);
      } finally {
        releaseCallback.resolve();
        await source.dispose();
      }
    });
  }

  it('drains blocked producers before completing a backpressured session', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 1 });
    const iterator = source[Symbol.asyncIterator]();
    await sink.push(1);
    await sink.push(2);
    const blocked = [sink.push(3), sink.push(4)];
    sink.complete();
    // Producers already blocked on a full buffer are admitted and delivered;
    // a push after complete() resolves but is not delivered.
    await sink.push(99);
    const values: number[] = [];
    for (let item = await iterator.next(); !item.done; item = await iterator.next()) values.push(item.value);
    await Promise.all(blocked);
    expect(values).toEqual([1, 2, 3, 4]);
    expect(source.value).toBe(4);
    source.dispose();
  });

  it('coalesces the newest session value while retaining its pending prefix in analog mode', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 3, mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([1, 2, 3, 4, 5].map(value => sink.push(value)));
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 3, mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    for (const value of [1, 2, 3, 4, 5]) await sink.push(value);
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
    const source = __streamixConnectChannel<number>((nextSink, nextSignal) => {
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

    await sink.push(1);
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
    const source = __streamixConnectChannel<number>(s => { sink = s; });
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
    await Promise.all([sink.push(1), sink.push(2)]);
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
    await sink.push(3);
    await replayed;
    expect(replay).toEqual([[2, 1], [3, 2]]);
    await first();
    await second();
    source.dispose();
  });

  it('resolves a pending pull when the iterator is returned', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; });
    void sink;
    const iterator = source[Symbol.asyncIterator]();
    const pending = iterator.next();
    await iterator.return?.();
    expect(await pending).toEqual(DONE);
    await source.dispose();
  });

  it('drains accepted events before completing', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; });
    const iterator = source[Symbol.asyncIterator]();
    const first = sink.push(10);
    const second = sink.push(20);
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
    const source = __streamixConnectChannel<number>((s, controllerSignal) => {
      sink = s;
      signal = controllerSignal;
    });
    const errors: Error[] = [];
    const unsubscribeError = source.onError(error => errors.push(error));
    const iterator = source[Symbol.asyncIterator]();
    const pending = iterator.next();
    const assertion = expectAsync(pending).toBeRejectedWithError('failed');
    sink.fail('failed');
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 2 });
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const subscription = source.subscribe(async () => {
      markStarted();
      await new Promise<void>(resolve => { release = resolve; });
    });

    let resolved = false;
    const pushed = sink.push(1).then(() => { resolved = true; });
    await started;
    expect(resolved).toBeTrue();

    release();
    await pushed;
    await subscription();
    source.dispose();
  });

  it('applies backpressure only when the bounded buffer is full', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 1 });
    const iterator = source[Symbol.asyncIterator]();
    await sink.push(1);
    // Admission, not delivery: this resolves without waiting for the consumer.
    await sink.push(2);

    let thirdResolved = false;
    const third = sink.push(3).then(() => { thirdResolved = true; });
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { mode: 'analog' });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([sink.push(1), sink.push(2), sink.push(3)]);
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    await iterator.return?.();
    source.dispose();
  });

  it('releases an asynchronous connector even after unsubscribe', async () => {
    let release!: (cleanup: () => void) => void;
    let cleanups = 0;
    const source = __streamixConnectChannel<number>(() => new Promise<void | (() => void)>(resolve => { release = resolve; }));
    const subscription = source.subscribe();
    const stopped = subscription();
    release(() => { cleanups++; });
    await stopped;
    expect(cleanups).toBe(1);
    source.dispose();
  });

  it('isolates sessions so an old callback cannot inject into a new connection', async () => {
    const sinks: PushSink<number>[] = [];
    const source = __streamixConnectChannel<number>(sink => { sinks.push(sink); });
    const first = source.subscribe();
    await first();
    const events: number[] = [];
    const second = source.subscribe(value => events.push(value));
    await sinks[0].push(999);
    await sinks[1].push(3);
    expect(events).toEqual([3]);
    await second();
    source.dispose();
  });

  it('validates capacity and fails on explicit overflow policy', async () => {
    expect(() => __streamixConnectChannel(() => {}, { capacity: 0 })).toThrowError(RangeError);
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 1, overflow: 'error' });
    const errors: Error[] = [];
    const sub = source.subscribe(async () => { await tick(); });
    const errSub = source.onError(error => errors.push(error));
    const first = sink.push(1);
    const second = sink.push(2);
    const third = sink.push(3);
    await Promise.all([first, second, third]);
    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain('capacity');
    await sub();
    await errSub();
    source.dispose();
  });

  it('pulls directly from the bounded buffer when prefetch is disabled', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 2, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await sink.push(1);
    await sink.push(2);

    // No per-iterator prefetch queue: the third admission is backpressured
    // until a pull frees a buffer slot.
    let thirdResolved = false;
    const third = sink.push(3).then(() => { thirdResolved = true; });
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    const produced: number[] = [];
    let completed = false;
    const producer = (async () => {
      for (let value = 1; value <= 3; value += 1) {
        await sink.push(value);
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await sink.push(1);
    let secondResolved = false;
    const second = sink.push(2).then(() => { secondResolved = true; });
    let thirdResolved = false;
    const third = sink.push(3).then(() => { thirdResolved = true; });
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
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { mode: 'analog', capacity: 1, prefetch: false });
    const iterator = source[Symbol.asyncIterator]();
    await Promise.all([sink.push(1), sink.push(2), sink.push(3)]);
    expect(await iterator.next()).toEqual({ done: false, value: 3 });
    expect(source.value).toBe(3);
    await iterator.return?.();
    source.dispose();
  });

  it('notifies subscribers when a pull-mode iterator takes a value', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 2, prefetch: false });
    const seen: number[] = [];
    const subscription = source.subscribe(value => { seen.push(value); });
    const iterator = source[Symbol.asyncIterator]();
    await sink.push(1);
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
    expect(() => __streamixConnectChannel(() => {}, { prefetch: 'yes' as never })).toThrowError(TypeError);
  });

  it('exposes a read-only source without the underlying writable atom methods', () => {
    const source = __streamixConnectChannel<number>(() => {});
    try {
      for (const name of ['next', 'set', 'fail', 'recover', 'clearError']) {
        expect((source as any)[name]).toBeUndefined();
      }
    } finally {
      source.dispose();
    }
  });

  it('surfaces synchronous and asynchronous listener failures on the error channel', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; });
    const errors: Error[] = [];
    const stopError = source.onError(error => errors.push(error));
    const stopSync = source.subscribe(() => { throw new Error('sync listener'); });
    const stopAsync = source.subscribe(async () => { throw new Error('async listener'); });

    try {
      await sink.push(1);
      for (let index = 0; index < 20 && errors.length < 2; index++) await tick();
      expect(errors.map(error => error.message)).toEqual(['sync listener', 'async listener']);
    } finally {
      await stopSync();
      await stopAsync();
      await stopError();
      await source.dispose();
    }
  });

  it('defers subscriber dispatch until a transaction commits', () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; });
    const iterator = source[Symbol.asyncIterator]() as StreamixSource<number>;
    const seen: number[] = [];
    const stop = source.subscribe(value => seen.push(value));

    try {
      let inside: number[] = [];
      transaction(() => {
        void sink.push(1);
        iterator.pollSync!();
        inside = [...seen];
      });
      expect(inside).toEqual([]);
      expect(seen).toEqual([1]);
    } finally {
      stop();
      void iterator.return?.();
      source.dispose();
    }
  });

  it('reports no buffered events while the pump awaits listener delivery', async () => {
    let sink!: PushSink<number>;
    const source = __streamixConnectChannel<number>(s => { sink = s; }, { capacity: 4 });
    const iterator = source[Symbol.asyncIterator]() as StreamixSource<number>;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stop = source.subscribe(async () => {
      started.resolve();
      await release.promise;
    });

    try {
      await sink.push(1);
      await sink.push(2);
      await started.promise;
      // Consume the prefetched value so only the source backlog remains while
      // the pump waits for the listener.
      expect(await iterator.next()).toEqual(NEXT(1));
      expect(iterator.hasBufferedEvents!()).toBeFalse();
      expect(iterator.pollSync!().status).toBe('unavailable');

      release.resolve();
      await tick();
    } finally {
      release.resolve();
      stop();
      void iterator.return?.();
      await source.dispose();
    }
  });
});
