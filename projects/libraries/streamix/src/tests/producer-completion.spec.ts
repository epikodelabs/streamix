import { asReadable, atom, createSubscription, derived, disposeAsync, DONE, flow, from, fromIterator, hasAtomEmitted, iterate, NEXT, pipe, using } from '@epikodelabs/streamix';
import { bindProducerCompletion, getProducerCompletion } from '../lib/atoms/delivery';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

describe('producer completion', () => {
  it('detaches producer and completion observers when the atom is disposed', async () => {
    const source = atom(1);
    const view = asReadable(source);
    let complete!: () => void;
    const detach = jasmine.createSpy('detach producer');
    bindProducerCompletion(source, { completed: false, onComplete(listener) { complete = listener; return detach; } });
    const completed = jasmine.createSpy('completion observer');
    const disposed = jasmine.createSpy('disposal observer');
    const reentrant = jasmine.createSpy('reentrant disposal observer');
    const late = jasmine.createSpy('late disposal observer');
    const slot = getProducerCompletion(view)!;
    slot.onComplete(completed);
    slot.onDispose!(() => { disposed(); slot.onDispose!(reentrant); });

    await source.dispose();
    await source.dispose();
    slot.onDispose!(late);
    slot.onComplete(completed);
    complete();

    expect(detach).toHaveBeenCalledTimes(1);
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(reentrant).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenCalledTimes(1);
    expect(completed).not.toHaveBeenCalled();
    expect(slot.completed).toBeFalse();
  });

  it('handles disposal observers added after a terminal failure with no existing slot', () => {
    const source = atom(1);
    source.fail(new Error('terminated'), { terminate: true });
    const slot = getProducerCompletion(source)!;
    const disposed = jasmine.createSpy('late disposal observer');
    slot.onDispose!(disposed);
    expect(disposed).toHaveBeenCalledTimes(1);
  });

  it('ignores a completion callback captured before producer replacement', async () => {
    const source = atom(1);
    const producer = () => {
      let complete!: () => void;
      const detach = jasmine.createSpy('detach producer');
      return {
        completed: false, detach, complete: () => complete(),
        onComplete(listener: () => void) { complete = listener; return detach; },
      };
    };
    const first = producer(), second = producer();
    bindProducerCompletion(source, first);
    const slot = getProducerCompletion(source)!;
    const completed = jasmine.createSpy('completion observer');
    slot.onComplete(completed);

    bindProducerCompletion(source, second);
    first.complete();
    expect(completed).not.toHaveBeenCalled();
    second.complete();
    second.complete();
    await source.dispose();
    expect(first.detach).toHaveBeenCalledTimes(1);
    expect(second.detach).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(slot.completed).toBeTrue();
  });

  it('keeps the new unsubscribe when synchronous completion rebinds the slot', async () => {
    const source = atom(1);
    const detachFirst = jasmine.createSpy('detach first');
    const detachSecond = jasmine.createSpy('detach second');
    const slot = getProducerCompletion(source)!;
    slot.onComplete(() => {
      bindProducerCompletion(source, { completed: false, onComplete: () => detachSecond });
    });
    bindProducerCompletion(source, {
      completed: true,
      onComplete(listener) { listener(); return detachFirst; },
    });

    expect(slot.completed).toBeFalse();
    expect(detachFirst).toHaveBeenCalledTimes(1);
    expect(detachSecond).not.toHaveBeenCalled();
    await source.dispose();
    expect(detachSecond).toHaveBeenCalledTimes(1);
  });

  for (const wrapped of [false, true]) {
    it('delivers the final value before reporting natural cleanup failure, wrapped=' + wrapped, async () => {
      const failure = new Error('producer cleanup failed');
      const close = jasmine.createSpy('return').and.rejectWith(failure);
      const dispose = jasmine.createSpy('owner dispose');
      const input = {
        [Symbol.asyncIterator]() {
          let emitted = false;
          return { next: async () => emitted ? DONE : (emitted = true, NEXT(7)), return: close };
        },
      };
      const source = wrapped
        ? using({ acquire: () => undefined, stream: () => pipe(input), dispose })
        : fromIterator(input);
      const iterator = source[Symbol.asyncIterator]();
      expect(await iterator.next()).toEqual(NEXT(7));
      await expectAsync(Promise.resolve(iterator.next())).toBeRejectedWith(failure);
      expect(close).toHaveBeenCalledTimes(1);
      expect(dispose).toHaveBeenCalledTimes(wrapped ? 1 : 0);
    });
  }

  it('shares pending async teardown with a reentrant unsubscribe observer', async () => {
    const gate = Promise.withResolvers<void>();
    const failure = new Error('subscription teardown failed');
    let inside: unknown;
    const unsubscribe = createSubscription(async () => {
      inside = unsubscribe();
      await gate.promise;
    });
    const outside = unsubscribe();
    expect(inside).toBe(outside);
    let settled = false;
    void Promise.resolve(inside).then(() => { settled = true; }, () => { settled = true; });
    await tick();
    expect(settled).toBeFalse();
    gate.reject(failure);
    await expectAsync(Promise.resolve(inside)).toBeRejectedWith(failure);
    await expectAsync(Promise.resolve(outside)).toBeRejectedWith(failure);
  });

  it('does not wait on itself when teardown returns its reentrant completion', async () => {
    const unsubscribe: ReturnType<typeof createSubscription> = createSubscription(() => unsubscribe());
    await expectAsync(Promise.resolve(unsubscribe())).toBeResolved();
    expect(unsubscribe.unsubscribed).toBeTrue();
  });

  it('waits for an iterator acquired during reentrant disposal and reports its close failure', async () => {
    const cleanup = Promise.withResolvers<IteratorResult<number>>();
    const failure = new Error('late iterator close failed');
    const next = jasmine.createSpy('next').and.resolveTo(DONE);
    const close = jasmine.createSpy('return').and.returnValue(cleanup.promise);
    let disposal: ReturnType<typeof source.dispose> | undefined;
    const source = fromIterator<number>({
      [Symbol.asyncIterator]: () => {
        disposal = source.dispose();
        return { next, return: close };
      },
    });
    expect(await iterate(source).next()).toEqual(DONE);
    const rejected = expectAsync(Promise.resolve(disposal)).toBeRejectedWith(failure);
    let settled = false;
    void Promise.resolve(disposal).then(() => { settled = true; }, () => { settled = true; });
    await tick();
    expect(settled).toBeFalse();
    expect(next).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    cleanup.reject(failure);
    await rejected;
  });

  it('stops deliveries immediately and returns the same promise until disposal completes', async () => {
    const cleanup = Promise.withResolvers<void>();
    const close = jasmine.createSpy('return').and.callFake(async () => {
      await cleanup.promise;
      return DONE;
    });
    const source = fromIterator<number>({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: close,
      }),
    });
    const reader = iterate(source);
    const read = reader.next();
    const disposal = source.dispose();
    let completed = false;
    void Promise.resolve(disposal).then(() => { completed = true; });

    expect(source.disposed).toBeTrue();
    expect(source.dispose()).toBe(disposal);
    expect(await read).toEqual(DONE);
    expect(completed).toBeFalse();
    expect(close).toHaveBeenCalledTimes(1);

    cleanup.resolve();
    await disposal;
    expect(completed).toBeTrue();
  });

  it('reports source cleanup rejection to every disposal waiter', async () => {
    const failure = new Error('cleanup failed');
    const close = jasmine.createSpy('return').and.rejectWith(failure);
    const source = flow<number>({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: close,
      }),
    });
    source.subscribe();

    const first = disposeAsync(source);
    const second = disposeAsync(asReadable(source));
    await expectAsync(first).toBeRejectedWith(failure);
    await expectAsync(second).toBeRejectedWith(failure);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('can stop waiting for a source return that never settles', async () => {
    const close = jasmine.createSpy('return').and.callFake(() => new Promise(() => {}));
    const source = fromIterator<number>({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: close,
      }),
    });
    const read = iterate(source).next();
    const controller = new AbortController();
    const reason = new Error('disposal wait expired');
    const waiting = disposeAsync(source, { signal: controller.signal });
    controller.abort(reason);

    await expectAsync(waiting).toBeRejectedWith(reason);
    expect(await read).toEqual(DONE);
    expect(source.disposed).toBeTrue();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('releases one producer and retains the final state for late consumers', async () => {
    let starts = 0;
    let cleanups = 0;
    const source = flow(async function* () {
      starts++;
      try { yield 1; yield 2; }
      finally { cleanups++; }
    });
    try {
      expect(await collect(source)).toEqual([1, 2]);
      expect(source.disposed).toBeFalse();
      expect(source.value).toBe(2);
      expect(source.previous).toBe(1);
      expect(source.subscriberCount).toBe(0);
      expect(cleanups).toBe(1);

      const seen: number[] = [];
      const stop = source.subscribe(value => seen.push(value));
      expect(seen).toEqual([2]);
      await stop();
      expect(source.disposed).toBeFalse();
      expect(await collect(source)).toEqual([2]);
      expect(starts).toBe(1);
      source.dispose();
      expect(source.disposed).toBeTrue();
      expect(cleanups).toBe(1);
    } finally { source.dispose(); }
  });

  it('finishes empty sources without fabricating a value', async () => {
    const source = flow<number>([]);
    try {
      expect(await collect(source)).toEqual([]);
      expect(source.disposed).toBeFalse();
      expect(source.safeValue).toBeUndefined();
      expect(hasAtomEmitted(source)).toBeFalse();
      const listener = jasmine.createSpy('value');
      const stop = source.subscribe(listener);
      expect(listener).not.toHaveBeenCalled();
      await stop();
      expect(await collect(source)).toEqual([]);
      expect(source.disposed).toBeFalse();
    } finally { source.dispose(); }
  });

  it('distinguishes an emitted undefined value from empty completion', async () => {
    const source = flow([undefined]);
    try {
      expect(await collect(source)).toEqual([undefined]);
      expect(hasAtomEmitted(source)).toBeTrue();
      expect(source.value).toBeUndefined();
      expect(await collect(source)).toEqual([undefined]);
    } finally { source.dispose(); }
  });

  it('waits for a busy subscriber before completing', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const source = flow([1, 2, 3]);
    const seen: number[] = [];
    const stop = source.subscribe(async value => {
      seen.push(value);
      if (value === 1) await gate;
    });
    try {
      let completed = false;
      const collected = collect(source).then(values => { completed = true; return values; });
      await tick();

      // Coordinated admission: the flow published only the first value and
      // has not completed while its subscriber is still busy.
      expect(seen).toEqual([1]);
      expect(source.value).toBe(1);
      expect(completed).toBeFalse();

      release();
      expect(await collected).toEqual([1, 2, 3]);
      expect(seen).toEqual([1, 2, 3]);
      await stop();
      expect(source.disposed).toBeFalse();
    } finally { release(); await stop(); source.dispose(); }
  });

  it('delivers the final analog value without duplicating it on completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const source = flow([1, 2, 3], { mode: 'analog' });
    const seen: number[] = [];
    const stop = source.subscribe(async value => {
      seen.push(value);
      if (value === 1) await gate;
    });
    try {
      await collect(source);
      expect(getProducerCompletion(source)?.completed).toBeTrue();
      expect(source.value).toBe(3);
      expect(source.dirty).toBeFalse();
      release();
      await tick();
      expect(seen).toEqual([1, 3]);
    } finally { release(); await stop(); source.dispose(); }
  });

  it('forwards completion through readonly views for direct iteration', async () => {
    const source = flow([1, 2]);
    const view = asReadable(source);
    try {
      expect(await collect(iterate(view))).toEqual([1, 2]);
      expect(await collect(iterate(view))).toEqual([2]);
      expect(view.value).toBe(2);
      expect(view.disposed).toBeFalse();
    } finally { source.dispose(); }
  });

  it('also forwards explicit disposal through readonly views', async () => {
    const source = atom<number>();
    const iterator = iterate(asReadable(source));
    const pending = iterator.next();
    source.dispose();
    expect((await pending).done).toBeTrue();
  });

  it('keeps completed source values available to derived atoms', async () => {
    const source = flow([2]);
    let result: ReturnType<typeof derived<number>> | undefined;
    try {
      await collect(source);
      result = derived(() => source.value * 2);
      expect(result.value).toBe(4);
    } finally { result?.dispose(); source.dispose(); }
  });

  it('replays only the retained current value after a from() producer completes', async () => {
    const source = from([1, 2]);
    const seen: number[] = [];
    const stop = source.subscribe(value => seen.push(value));
    try {
      for (let i = 0; i < 20 && !getProducerCompletion(source)?.completed; i++) await tick();
      expect(seen).toEqual([1, 2]);
      expect(source.value).toBe(2);
      expect(await collect(source)).toEqual([2]);
      await stop();
      expect(source.disposed).toBeFalse();
    } finally { await stop(); source.dispose(); }
  });

  it('uses retained state when a from() iterator is first pulled after completion', async () => {
    const source = from([1, 2]);
    const iterator = source[Symbol.asyncIterator]();
    const stop = source.subscribe(() => {});
    try {
      for (let i = 0; i < 20 && !getProducerCompletion(source)?.completed; i++) await tick();
      expect(getProducerCompletion(source)?.completed).toBeTrue();
      expect(await iterator.next()).toEqual({ value: 2, done: false });
      expect((await iterator.next()).done).toBeTrue();
      expect(source.disposed).toBeFalse();
    } finally { await iterator.return?.(); await stop(); source.dispose(); }
  });
});
