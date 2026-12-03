import {
  atom, bufferCount, concatMap, pushChannel, createOperator, DONE, exhaustMap, fork, mergeMap, NEXT,
  pipe, select, switchMap, take, takeUntil,
} from '@epikodelabs/streamix';

async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Expected the operation to settle')), 1000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

describe('Streamix runtime audit regressions', () => {
  const forkProjection = (project: (value: number) => Promise<AsyncIterable<number>>) =>
    fork<number, number>({ on: () => true, handler: project });

  for (const flatten of [
    switchMap<number, number>, mergeMap<number, number>, concatMap<number, number>,
    exhaustMap<number, number>, forkProjection,
  ]) {
    it(`cancels ${flatten.name} before its projection settles and closes a late child`, async () => {
      const started = Promise.withResolvers<void>();
      const projection = Promise.withResolvers<AsyncIterable<number>>();
      const closed = Promise.withResolvers<void>();
      const childPull = jasmine.createSpy('child pull').and.resolveTo(NEXT(7));
      const input = {
        next: jasmine.createSpy('outer next').and.returnValues(Promise.resolve(NEXT(1)), new Promise(() => {})),
        return: async () => DONE,
      };
      const output = flatten(() => {
        started.resolve();
        return projection.promise;
      }).apply(input);
      const pending = output.next();
      await within(started.promise);

      try {
        expect((await within(output.return!())).done).toBeTrue();
        expect(await within(pending)).toEqual(DONE);
      } finally {
        projection.resolve({
          [Symbol.asyncIterator]: () => ({
            next: childPull,
            return: async () => { closed.resolve(); return DONE; },
          }),
        });
      }
      await within(closed.promise);
      expect(childPull).not.toHaveBeenCalled();
    });
  }

  it('releases a fork read while a predicate is pending and skips its handler', async () => {
    const started = Promise.withResolvers<void>();
    const predicate = Promise.withResolvers<boolean>();
    const handler = jasmine.createSpy('fork handler').and.returnValue([2]);
    const close = jasmine.createSpy('source return').and.resolveTo(DONE);
    const output = fork<number, number>({
      on: () => { started.resolve(); return predicate.promise; },
      handler,
    }).apply({ next: async () => NEXT(1), return: close });

    const pending = output.next();
    await within(started.promise);
    try {
      await within(output.return!());
      expect(await within(pending)).toEqual(DONE);
    } finally {
      predicate.resolve(true);
    }
    await predicate.promise;
    expect(handler).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('serves the first pending switchMap pull before settling the second on return', async () => {
    const source = pushChannel<number>();
    const output = switchMap<number, number>(value => [value]).apply(source);
    const first = output.next();
    const second = output.next();
    source.push(7);

    try {
      expect(await within(first)).toEqual(NEXT(7));
    } finally {
      await within(output.return!());
    }
    expect(await within(second)).toEqual(DONE);
  });

  it('disposes a switchMap flow after superseding an unresolved projection', async () => {
    const source = atom<number>();
    const started = Promise.withResolvers<void>();
    const projection = Promise.withResolvers<number>();
    const output = pipe(source, switchMap(value => {
      if (value !== 1) return [value];
      started.resolve();
      return projection.promise;
    }));
    const iterator = output[Symbol.asyncIterator]();
    try {
      const pending = iterator.next();
      source.next(1);
      await within(started.promise);
      source.next(2);
      expect(await within(pending)).toEqual(NEXT(2));
      await within(Promise.resolve(output.dispose()));
    } finally {
      projection.resolve(1);
      await iterator.return?.();
      await output.dispose();
      await source.dispose();
    }
  });

  for (const mode of ['poll', 'readiness'] as const) {
    it(`allows cancellation during a continuously ready switchMap source (${mode})`, async () => {
      const total = 2048;
      let polls = 0;
      const close = jasmine.createSpy('source return').and.resolveTo(DONE);
      const input = {
        next: async () => DONE,
        pollSync: () => ({
          status: 'available' as const,
          result: polls < total ? NEXT(++polls) : DONE,
        }),
        onReady: mode === 'readiness' ? () => () => {} : undefined,
        return: close,
      };
      const turn = new Promise<void>(resolve => setTimeout(resolve, 0));
      const output = switchMap<number, number>(() => []).apply(input);
      await turn;
      const beforeCancellation = polls;
      await within(output.return!());
      expect(beforeCancellation).toBeLessThan(total);
      expect(close).toHaveBeenCalledTimes(1);
    });
  }

  it('delivers takeUntil completion while upstream cleanup is pending', async () => {
    const signal = Promise.withResolvers<boolean>();
    const cleanup = Promise.withResolvers<typeof DONE>();
    const close = jasmine.createSpy('upstream return').and.returnValue(cleanup.promise);
    const output = takeUntil(signal.promise).apply({
      next: () => new Promise(() => {}),
      return: close,
    });
    const pending = output.next();
    signal.resolve(true);
    try {
      expect(await within(pending)).toEqual(DONE);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      cleanup.resolve(DONE);
    }
  });

  it('waits for each tuple source to emit, including when its first value is undefined', async () => {
    const a = atom<number | undefined>();
    const b = atom(1);
    const tuple = pipe([a, b]);
    const iterator = tuple[Symbol.asyncIterator]();
    try {
      const first = iterator.next();
      b.next(2);
      a.next(undefined);
      expect(await within(first)).toEqual(NEXT<[number | undefined, number]>([undefined, 2]));
    } finally {
      await iterator.return?.();
      await tuple.dispose();
      await a.dispose();
      await b.dispose();
    }
  });

  it('serves tuple pulls in order and releases remaining pulls on return', async () => {
    const a = atom(0);
    const b = atom(1);
    let input!: AsyncIterator<number[]>;
    const capture = createOperator<number[], number[]>('capture', source => {
      input = source;
      // Activate without pulling the iterator that this test drives directly.
      return { next: () => new Promise<IteratorResult<number[]>>(() => {}) };
    });
    const tuple = pipe([a, b], capture);
    const stop = tuple.subscribe();
    try {
      expect(await within(input.next())).toEqual(NEXT([0, 1]));
      const first = input.next();
      const second = input.next();
      const last = input.next();
      b.next(2);
      b.next(3);
      expect(await within(first)).toEqual(NEXT([0, 2]));
      expect(await within(second)).toEqual(NEXT([0, 3]));
      await input.return?.();
      expect(await within(last)).toEqual(DONE);
    } finally {
      await stop();
      await tuple.dispose();
      await a.dispose();
      await b.dispose();
    }
  });

  it('returns the select source on exhaustion and on cancellation', async () => {
    for (const cancel of [false, true]) {
      const close = jasmine.createSpy('upstream return').and.resolveTo(DONE);
      const input = { next: async () => NEXT(1), return: close };
      const output = select([0].values()).apply(input);
      expect(await output.next()).toEqual(NEXT(1));
      if (!cancel) expect(await output.next()).toEqual(DONE);
      await output.return?.();
      expect(close).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects invalid counts and preserves supported unbounded counts', () => {
    for (const value of [NaN, 1.5]) {
      expect(() => take(value)).toThrowError(RangeError);
      expect(() => bufferCount(value)).toThrowError(RangeError);
    }
    expect(() => take(Infinity)).not.toThrow();
    expect(() => take(-1)).not.toThrow();
    expect(() => bufferCount()).not.toThrow();
  });
});
