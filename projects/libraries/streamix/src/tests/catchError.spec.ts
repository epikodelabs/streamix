import { catchError, createAsyncPushable, from, iterate, map, pipe } from '@epikodelabs/streamix';

describe('catchError', () => {
  let handlerMock: jasmine.Spy;

  beforeEach(() => {
    handlerMock = jasmine.createSpy('handlerMock').and.returnValue(Promise.resolve(undefined));
  });

  it('should handle errors from a stream and not propagate them', async () => {
    const source = createAsyncPushable<number>();
    const error = new Error("Unhandled exception.");

    const atom = pipe(
      source,
      map(() => { throw error; }),
      catchError(handlerMock)
    );

    const results: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(atom)) {
        results.push(value);
      }
    })();

    source.push(1);
    source.dispose();
    await finished;

    expect(handlerMock).toHaveBeenCalled();
    expect(results).toEqual([]);
  });

  it('recovers with a fallback stream after the first error', async () => {
    const source = createAsyncPushable<number>();
    const atom = pipe(
      source,
      map(value => {
        if (value === 2) throw new Error('boom');
        return value;
      }),
      catchError(() => from([10, 20])),
    );

    const results: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(atom)) results.push(value);
    })();

    source.push(1);
    source.push(2);
    await finished;

    expect(results).toEqual([1, 10, 20]);
    source.dispose();
  });

  it('propagates errors from the fallback stream', async () => {
    const source = createAsyncPushable<number>();
    const atom = pipe(
      source,
      map(() => { throw new Error('source failed'); }),
      catchError(() => { throw new Error('fallback failed'); }),
    );

    const finished = (async () => {
      for await (const _ of iterate(atom)) void _;
    })();

    source.push(1);
    await expectAsync(finished).toBeRejectedWithError('fallback failed');
    source.dispose();
  });

  it('closes the fallback iterator when the consumer returns', async () => {
    const fallbackReturn = jasmine.createSpy('fallback return');
    const fallback = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: 10 }),
        return: fallbackReturn,
      }),
    };
    const source = createAsyncPushable<number>();
    const atom = pipe(
      source,
      map(() => { throw new Error('boom'); }),
      catchError(() => fallback),
    );
    const iterator = iterate(atom)[Symbol.asyncIterator]();

    source.push(1);
    expect(await iterator.next()).toEqual({ done: false, value: 10 });
    await iterator.return?.();
    expect(fallbackReturn).toHaveBeenCalled();
    source.dispose();
  });

  it('should propagate errors if catchError is not present', async () => {
    const source = createAsyncPushable<number>();
    const error = new Error("Unhandled exception.");

    const atom = pipe(source, map(() => { throw error; }));

    source.push(1);
    source.dispose();

    let caught: Error | undefined;
    try {
      for await (const _ of iterate(atom)) {
        // consume
      }
    } catch (err) {
      caught = err as Error;
    }

    await new Promise(resolve => setTimeout(resolve, 10));

    expect(caught).toBe(error);
    expect(handlerMock).not.toHaveBeenCalled();
  });

  it('should complete after catching the first error', async () => {
    const error = new Error('Unhandled exception.');
    const source = createAsyncPushable<number>();

    const atom = pipe(
      source,
      map((value) => {
        if (value === 2) {
          throw error;
        }
        return value;
      }),
      catchError(handlerMock)
    );

    const results: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(atom)) {
        results.push(value);
      }
    })();

    source.push(1);
    source.push(2);
    await finished;

    expect(results).toEqual([1]);
    expect(handlerMock).toHaveBeenCalledTimes(1);
    expect(handlerMock).toHaveBeenCalledWith(error);
  });

  it('should not trigger exception when catchError handles source error', async () => {
    const error = new Error('Source error.');
    const source = createAsyncPushable<number>();

    const atom = pipe(source, catchError(handlerMock));

    const results: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(atom)) {
        results.push(value);
      }
    })();

    source.push(1);
    source.fail(error);
    await finished;

    expect(results).toEqual([1]);
    expect(handlerMock).toHaveBeenCalledTimes(1);
    expect(handlerMock).toHaveBeenCalledWith(error);
  });

  it('should not call subscriber error callback when catchError handles source error', async () => {
    const error = new Error('Source error.');
    const source = createAsyncPushable<number>();

    const atom = pipe(source, catchError(handlerMock));

    const results: number[] = [];
    const finished = (async () => {
      for await (const value of iterate(atom)) {
        results.push(value);
      }
    })();

    source.push(1);
    source.fail(error);
    await finished;

    expect(handlerMock).toHaveBeenCalledTimes(1);
    expect(results).toEqual([1]);
  });
});
