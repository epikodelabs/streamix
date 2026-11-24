import {
  createAsyncPushable,
  DONE,
  NEXT,
} from '@epikodelabs/streamix';

describe('createAsyncPushable', () => {
  it('delivers overlapping reads in order and settles every remaining read on disposal', async () => {
    for (const conflate of [false, true]) {
      const source = createAsyncPushable<number>({ conflate });
      const reads = [source.next(), source.next(), source.next(), source.next()];
      source.push(7);
      source.push(8);
      source.dispose();
      expect(await Promise.all(reads)).toEqual([NEXT(7), NEXT(8), DONE, DONE]);
    }
  });

  it('delivers a terminal error to the oldest read and completes the later reads', async () => {
    const source = createAsyncPushable<number>();
    const first = source.next();
    const second = source.next();
    const error = new Error('push failed');
    source.fail(error);
    await expectAsync(first).toBeRejectedWith(error);
    expect(await second).toEqual(DONE);
  });

  it('settles both pending reads on explicit return', async () => {
    const source = createAsyncPushable<number>();
    const reads = [source.next(), source.next()];
    expect(await source.return!()).toEqual(DONE);
    expect(await Promise.all(reads)).toEqual([DONE, DONE]);
  });

  it('rejects both pending reads on explicit throw', async () => {
    const source = createAsyncPushable<number>();
    const reads = Promise.allSettled([source.next(), source.next()]);
    const error = new Error('injected error');
    await expectAsync(source.throw!(error)).toBeRejectedWith(error);
    expect(await reads).toEqual([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: error },
    ]);
  });

  it('is an AsyncIterable (Symbol.asyncIterator returns self)', async () => {
    const pushable = createAsyncPushable<number>();

    expect(typeof (pushable as any)[Symbol.asyncIterator]).toBe('function');
    expect((pushable as any)[Symbol.asyncIterator]()).toBe(pushable as any);

    pushable.dispose();
    expect(await pushable.next()).toEqual(DONE);
  });

  it('delivers pushed values to the consumer and completes', async () => {
    const pushable = createAsyncPushable<number>();

    const firstPull = pushable.next();
    await pushable.push(1);
    expect(await firstPull).toEqual(NEXT(1));

    const secondPull = pushable.next();
    await pushable.push(2);
    expect(await secondPull).toEqual(NEXT(2));

    const donePull = pushable.next();
    pushable.dispose();
    expect(await donePull).toEqual(DONE);
    expect(pushable.disposed).toBeTrue();

    expect(await pushable.next()).toEqual(DONE);
  });

  it('buffers pushes before the first pull', async () => {
    const pushable = createAsyncPushable<number>();

    // push is sync, returns void
    const result = pushable.push(123);
    expect(result).toBeUndefined();

    expect(await pushable.next()).toEqual(NEXT(123));

    pushable.dispose();
    expect(await pushable.next()).toEqual(DONE);
  });

  it('rejects a pending pull when error() is called', async () => {
    const pushable = createAsyncPushable<number>();

    const pending = pushable.next();
    pushable.fail(new Error('boom'));

    await expectAsync(pending).toBeRejectedWithError('boom');
    expect(pushable.disposed).toBeTrue();
  });

  it('preserves buffered order', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.push(1);
    pushable.push(2);
    pushable.push(3);

    expect(await pushable.next()).toEqual(NEXT(1));
    expect(await pushable.next()).toEqual(NEXT(2));
    expect(await pushable.next()).toEqual(NEXT(3));

    pushable.dispose();
  });

  it('supports synchronous pollSync()', () => {
    const pushable = createAsyncPushable<number>();

    pushable.push(10);

    expect(pushable.pollSync()).toEqual({ status: 'available', result: NEXT(10) });
    expect(pushable.pollSync()).toEqual({ status: 'unavailable' });

    pushable.dispose();
  });

  it('tracks buffered values', () => {
    const pushable = createAsyncPushable<number>();

    expect(pushable.hasBufferedEvents()).toBeFalse();

    pushable.push(1);

    expect(pushable.hasBufferedEvents()).toBeTrue();

    pushable.pollSync();

    expect(pushable.hasBufferedEvents()).toBeFalse();

    pushable.dispose();
  });

  it('return() completes the iterator', async () => {
    const pushable = createAsyncPushable<number>();

    expect(await pushable.return?.()).toEqual(DONE);

    expect(pushable.disposed).toBeTrue();
    expect(await pushable.next()).toEqual(DONE);
  });

  it('return() drops buffered values', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.push(1);
    pushable.push(2);

    expect(await pushable.next()).toEqual(NEXT(1));

    await pushable.return?.();

    expect(await pushable.next()).toEqual(DONE);
    expect(pushable.pollSync()).toEqual({ status: 'available', result: DONE });
  });

  it('throw() rejects and terminates', async () => {
    const pushable = createAsyncPushable<number>();

    await expectAsync(
      pushable.throw?.(new Error('boom'))
    ).toBeRejectedWithError('boom');

    expect(pushable.disposed).toBeTrue();
  });

  it('throw() drops buffered values', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.push(1);
    pushable.push(2);

    expect(await pushable.next()).toEqual(NEXT(1));

    await pushable.throw?.(new Error('boom')).catch(() => {});

    expect(await pushable.next()).toEqual(DONE);
  });

  it('rejects pending next after throw()', async () => {
    const pushable = createAsyncPushable<number>();

    const pending = pushable.next();

    await pushable.throw?.(new Error('boom')).catch(() => {});

    await expectAsync(pending)
      .toBeRejectedWithError('boom');
  });

  it('ignores pushes after dispose', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.dispose();

    pushable.push(1);

    expect(await pushable.next()).toEqual(DONE);
  });

  it('fail() behaves like error()', async () => {
    const pushable = createAsyncPushable<number>();

    const pending = pushable.next();

    pushable.fail(new Error('boom'));

    await expectAsync(pending)
      .toBeRejectedWithError('boom');
  });

  it('dispose() is idempotent', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.dispose();
    pushable.dispose();
    pushable.dispose();

    expect(await pushable.next()).toEqual(DONE);
  });

  it('conflates buffered values', async () => {
    const pushable = createAsyncPushable<number>({
      conflate: true
    });

    pushable.push(1);
    pushable.push(2);
    pushable.push(3);

    expect(await pushable.next()).toEqual(NEXT(3));

    pushable.dispose();
  });

  it('delivers immediately to waiting consumer even with conflate', async () => {
    const pushable = createAsyncPushable<number>({
      conflate: true
    });

    const pending = pushable.next();

    pushable.push(42);

    expect(await pending).toEqual(NEXT(42));

    pushable.dispose();
  });

  it('next always returns DONE after completion', async () => {
    const pushable = createAsyncPushable<number>();

    pushable.dispose();

    expect(await pushable.next()).toEqual(DONE);
    expect(await pushable.next()).toEqual(DONE);
    expect(await pushable.next()).toEqual(DONE);
  });
});
