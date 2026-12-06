import {
  pushChannel,
  DONE,
  NEXT,
} from '@epikodelabs/streamix';

describe('pushChannel', () => {
  it('delivers overlapping reads in order and settles every remaining read on disposal', async () => {
    for (const conflate of [false, true]) {
      const source = pushChannel<number>({ conflate });
      const reads = [source.next(), source.next(), source.next(), source.next()];
      source.push(7);
      source.push(8);
      source.complete();
      expect(await Promise.all(reads)).toEqual([NEXT(7), NEXT(8), DONE, DONE]);
    }
  });

  it('delivers a terminal error to the oldest read and completes the later reads', async () => {
    const source = pushChannel<number>();
    const first = source.next();
    const second = source.next();
    const error = new Error('push failed');
    source.fail(error);
    await expectAsync(first).toBeRejectedWith(error);
    expect(await second).toEqual(DONE);
  });

  it('settles both pending reads on explicit return', async () => {
    const source = pushChannel<number>();
    const reads = [source.next(), source.next()];
    expect(await source.return!()).toEqual(DONE);
    expect(await Promise.all(reads)).toEqual([DONE, DONE]);
  });

  it('rejects both pending reads on explicit throw', async () => {
    const source = pushChannel<number>();
    const reads = Promise.allSettled([source.next(), source.next()]);
    const error = new Error('injected error');
    await expectAsync(source.throw!(error)).toBeRejectedWith(error);
    expect(await reads).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
  });

  it('is an AsyncIterable (Symbol.asyncIterator returns self)', async () => {
    const channel = pushChannel<number>();

    expect(typeof (channel as any)[Symbol.asyncIterator]).toBe('function');
    expect((channel as any)[Symbol.asyncIterator]()).toBe(channel as any);

    channel.complete();
    expect(await channel.next()).toEqual(DONE);
  });

  it('delivers pushed values to the consumer and completes', async () => {
    const channel = pushChannel<number>();

    const firstPull = channel.next();
    await channel.push(1);
    expect(await firstPull).toEqual(NEXT(1));

    const secondPull = channel.next();
    await channel.push(2);
    expect(await secondPull).toEqual(NEXT(2));

    const donePull = channel.next();
    channel.complete();
    expect(await donePull).toEqual(DONE);
    expect(channel.disposed).toBeTrue();

    expect(await channel.next()).toEqual(DONE);
  });

  it('buffers pushes before the first pull', async () => {
    const channel = pushChannel<number>();

    // push is sync, returns void
    const result = channel.push(123);
    expect(result).toBeUndefined();

    expect(await channel.next()).toEqual(NEXT(123));

    channel.complete();
    expect(await channel.next()).toEqual(DONE);
  });

  it('rejects a pending pull when error() is called', async () => {
    const channel = pushChannel<number>();

    const pending = channel.next();
    channel.fail(new Error('boom'));

    await expectAsync(pending).toBeRejectedWithError('boom');
    expect(channel.disposed).toBeTrue();
  });

  it('preserves buffered order', async () => {
    const channel = pushChannel<number>();

    channel.push(1);
    channel.push(2);
    channel.push(3);

    expect(await channel.next()).toEqual(NEXT(1));
    expect(await channel.next()).toEqual(NEXT(2));
    expect(await channel.next()).toEqual(NEXT(3));

    channel.complete();
  });

  it('supports synchronous pollSync()', () => {
    const channel = pushChannel<number>();

    channel.push(10);

    expect(channel.pollSync()).toEqual({ status: 'available', result: NEXT(10) });
    expect(channel.pollSync()).toEqual({ status: 'unavailable' });

    channel.complete();
  });

  it('tracks buffered values', () => {
    const channel = pushChannel<number>();

    expect(channel.hasBufferedEvents()).toBeFalse();

    channel.push(1);

    expect(channel.hasBufferedEvents()).toBeTrue();

    channel.pollSync();

    expect(channel.hasBufferedEvents()).toBeFalse();

    channel.complete();
  });

  it('return() completes the iterator', async () => {
    const channel = pushChannel<number>();

    expect(await channel.return?.()).toEqual(DONE);

    expect(channel.disposed).toBeTrue();
    expect(await channel.next()).toEqual(DONE);
  });

  it('return() drops buffered values', async () => {
    const channel = pushChannel<number>();

    channel.push(1);
    channel.push(2);

    expect(await channel.next()).toEqual(NEXT(1));

    await channel.return?.();

    expect(await channel.next()).toEqual(DONE);
    expect(channel.pollSync()).toEqual({ status: 'available', result: DONE });
  });

  it('throw() rejects and terminates', async () => {
    const channel = pushChannel<number>();

    await expectAsync(
      channel.throw?.(new Error('boom'))
    ).toBeRejectedWithError('boom');

    expect(channel.disposed).toBeTrue();
  });

  it('throw() drops buffered values', async () => {
    const channel = pushChannel<number>();

    channel.push(1);
    channel.push(2);

    expect(await channel.next()).toEqual(NEXT(1));

    await channel.throw?.(new Error('boom')).catch(() => {});

    expect(await channel.next()).toEqual(DONE);
  });

  it('rejects pending next after throw()', async () => {
    const channel = pushChannel<number>();

    const pending = channel.next();

    await channel.throw?.(new Error('boom')).catch(() => {});

    await expectAsync(pending)
      .toBeRejectedWithError('boom');
  });

  it('ignores pushes after dispose', async () => {
    const channel = pushChannel<number>();

    channel.complete();

    channel.push(1);

    expect(await channel.next()).toEqual(DONE);
  });

  it('fail() behaves like error()', async () => {
    const channel = pushChannel<number>();

    const pending = channel.next();

    channel.fail(new Error('boom'));

    await expectAsync(pending)
      .toBeRejectedWithError('boom');
  });

  it('dispose() is idempotent', async () => {
    const channel = pushChannel<number>();

    channel.complete();
    channel.complete();
    channel.complete();

    expect(await channel.next()).toEqual(DONE);
  });

  it('conflates buffered values', async () => {
    const channel = pushChannel<number>({
      conflate: true
    });

    channel.push(1);
    channel.push(2);
    channel.push(3);

    expect(await channel.next()).toEqual(NEXT(3));

    channel.complete();
  });

  it('delivers immediately to waiting consumer even with conflate', async () => {
    const channel = pushChannel<number>({
      conflate: true
    });

    const pending = channel.next();

    channel.push(42);

    expect(await pending).toEqual(NEXT(42));

    channel.complete();
  });

  it('next always returns DONE after completion', async () => {
    const channel = pushChannel<number>();

    channel.complete();

    expect(await channel.next()).toEqual(DONE);
    expect(await channel.next()).toEqual(DONE);
    expect(await channel.next()).toEqual(DONE);
  });

  it('resolves waitForSpace immediately for every non-blocking overflow policy', async () => {
    for (const overflow of ['drop-oldest', 'drop-newest', 'replace-latest', 'error'] as const) {
      const channel = pushChannel<number>({ capacity: 1, overflow });
      channel.push(1);
      // The buffer is full, but push() never waits under these policies, so
      // waitForSpace() must not wait either.
      const ready = await Promise.race([
        channel.waitForSpace().then(() => 'ready'),
        new Promise<string>(resolve => setTimeout(() => resolve('stalled'), 20)),
      ]);
      expect(ready).toBe('ready');
      channel.complete();
    }
  });

  it('keeps waitForSpace blocked under the block policy until a slot frees', async () => {
    const channel = pushChannel<number>({ capacity: 1 });
    channel.push(1);

    let ready = false;
    const waiting = channel.waitForSpace().then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBeFalse();

    expect(await channel.next()).toEqual(NEXT(1));
    await waiting;
    expect(ready).toBeTrue();
    channel.complete();
  });

  it('resolves waitForSpace immediately for unbounded grow channels and conflation', async () => {
    const grow = pushChannel<number>();
    grow.push(1);
    grow.push(2);
    await expectAsync(grow.waitForSpace()).toBeResolved();
    grow.complete();

    const conflate = pushChannel<number>({ conflate: true });
    conflate.push(1);
    conflate.push(2);
    await expectAsync(conflate.waitForSpace()).toBeResolved();
    conflate.complete();
  });
});
