import { compose, correlate, pushChannel, pipe } from '@epikodelabs/streamix';
import { collect, sleep } from './helpers/operator';

describe('correlate', () => {
  it('reports a synchronous request cleanup failure and still closes responses', async () => {
    const responses = pushChannel<number>();
    const closeResponses = spyOn(responses as { return: NonNullable<AsyncIterator<unknown>['return']> }, 'return').and.callThrough();
    const output = correlate(responses, {
      requestKey: (value: number) => value,
      responseKey: value => value,
    }).apply({
      next: async () => ({ done: true, value: undefined }),
      return() { throw new Error('cleanup failed'); },
    });
    await expectAsync(output.next()).toBeRejectedWithError('cleanup failed');
    expect(closeResponses).toHaveBeenCalledTimes(1);
  });

  async function settleImmediatePulls(): Promise<void> {
    for (let step = 0; step < 32; step++) await Promise.resolve();
  }

  it('does not acquire responses or pull requests before the first read', async () => {
    const requestNext = jasmine.createSpy('request next').and.returnValues(
      Promise.resolve({ done: false, value: 1 }), Promise.resolve({ done: true, value: undefined }),
    );
    const requestReturn = jasmine.createSpy('request return').and.resolveTo({ done: true, value: undefined });
    const responseNext = jasmine.createSpy('response next').and.returnValues(
      Promise.resolve({ done: false, value: 1 }), Promise.resolve({ done: true, value: undefined }),
    );
    const responseReturn = jasmine.createSpy('response return').and.resolveTo({ done: true, value: undefined });
    const acquire = jasmine.createSpy('acquire response').and.returnValue({ next: responseNext, return: responseReturn });
    const responses: AsyncIterable<number> = { [Symbol.asyncIterator]: acquire };
    const operator = correlate(responses, { requestKey: (value: number) => value, responseKey: value => value });
    const unopened = operator.apply({ next: requestNext, return: requestReturn });
    await settleImmediatePulls();
    expect(requestNext).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    await unopened.return?.();
    expect(requestReturn).toHaveBeenCalledTimes(1);
    expect(acquire).not.toHaveBeenCalled();
    expect(responseReturn).not.toHaveBeenCalled();
    expect((await unopened.next()).done).toBeTrue();

    const output = operator.apply({ next: requestNext, return: requestReturn });
    try {
      expect((await output.next()).value).toEqual({ request: 1, response: 1 });
      expect((await output.next()).done).toBeTrue();
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(responseReturn).toHaveBeenCalledTimes(1);
      expect(requestReturn).toHaveBeenCalledTimes(2);
    } finally {
      await output.return?.();
    }
  });

  it('does not acquire either input when an unconsumed pipe is disposed', async () => {
    const requests = { [Symbol.asyncIterator]: jasmine.createSpy('acquire request') } as AsyncIterable<number>;
    const responses = { [Symbol.asyncIterator]: jasmine.createSpy('acquire response') } as AsyncIterable<number>;
    const result = pipe(requests, correlate(responses, {
      requestKey: (value: number) => value,
      responseKey: value => value,
      timeout: 10,
    }));
    await settleImmediatePulls();
    await result.dispose();
    expect(requests[Symbol.asyncIterator]).not.toHaveBeenCalled();
    expect(responses[Symbol.asyncIterator]).not.toHaveBeenCalled();
  });

  it('backpressures a fast producer of matched pairs when the consumer pauses', async () => {
    const responses = pushChannel<number>();
    let pulls = 0;
    const output = correlate(responses, {
      maxInFlight: 1,
      requestKey(value: number) { responses.push(value); return value; },
      responseKey: value => value,
    }).apply({
      next: async () => pulls === 100_000 ? { done: true, value: undefined } : { done: false, value: ++pulls },
    });

    try {
      expect((await output.next()).value).toEqual({ request: 1, response: 1 });
      await settleImmediatePulls();
      expect(pulls).toBe(2);
      expect((await output.next()).value).toEqual({ request: 2, response: 2 });
    } finally {
      await output.return?.();
    }
  });

  for (const composed of [false, true]) {
    it(`propagates backpressure through pipe (composed ${composed})`, async () => {
      const responses = pushChannel<number>();
      let pulls = 0;
      const requests: AsyncIterable<number> = {
        [Symbol.asyncIterator]() {
          return {
            next: async () => pulls === 100_000 ? { done: true, value: undefined } : { done: false, value: ++pulls },
          };
        },
      };
      const operator = correlate(responses, {
        maxInFlight: 1,
        requestKey(value: number) { responses.push(value); return value; },
        responseKey: value => value,
      });
      const result = pipe(requests, composed ? compose(operator) : operator);
      const output = result[Symbol.asyncIterator]();

      try {
        expect((await output.next()).value).toEqual({ request: 1, response: 1 });
        await settleImmediatePulls();
        expect(pulls).toBeLessThanOrEqual(4);
        expect((await output.next()).value).toEqual({ request: 2, response: 2 });
      } finally {
        await output.return?.();
        await result.dispose();
      }
    });
  }

  it('keeps the response pump running when outstanding requests reach the limit', async () => {
    const responses = pushChannel<number>();
    const registeredTwo = Promise.withResolvers<void>();
    const registeredThree = Promise.withResolvers<void>();
    let pulls = 0;
    const output = correlate(responses, {
      maxInFlight: 2,
      requestKey(value: number) {
        if (value === 2) registeredTwo.resolve();
        if (value === 3) registeredThree.resolve();
        return value;
      },
      responseKey: value => value,
    }).apply({
      next: async () => ({ done: false, value: ++pulls }),
    });

    try {
      const first = output.next();
      await registeredTwo.promise;
      await settleImmediatePulls();
      expect(pulls).toBe(2);
      responses.push(2);
      expect((await first).value).toEqual({ request: 2, response: 2 });
      await registeredThree.promise;
      responses.push(1);
      expect((await output.next()).value).toEqual({ request: 1, response: 1 });
    } finally {
      await output.return?.();
    }
  });

  it('matches replies and clears their timeouts while downstream is paused', async () => {
    jasmine.clock().install();
    const responses = pushChannel<number>();
    const registered = Promise.withResolvers<void>();
    const matched = Promise.withResolvers<void>();
    let pulls = 0;
    const output = correlate(responses, {
      maxInFlight: 3,
      timeout: 10,
      requestKey(value: number) { if (value === 3) registered.resolve(); return value; },
      responseKey(value) { if (value === 3) matched.resolve(); return value; },
    }).apply({
      next: async () => pulls === 3 ? { done: true, value: undefined } : { done: false, value: ++pulls },
    });

    try {
      const first = output.next();
      await registered.promise;
      for (const value of [1, 2, 3]) responses.push(value);
      await matched.promise;
      jasmine.clock().tick(10);

      expect((await first).value).toEqual({ request: 1, response: 1 });
      for (const value of [2, 3]) {
        expect((await output.next()).value).toEqual({ request: value, response: value });
      }
      expect((await output.next()).done).toBeTrue();
    } finally {
      jasmine.clock().uninstall();
      await output.return?.();
    }
  });

  it('pulls a synchronous response iterable lazily', async () => {
    let pulls = 0;
    const responses = {
      *[Symbol.iterator]() {
        for (let value = 1; value <= 100_000; value++) {
          pulls++;
          yield value;
        }
      },
    };
    let requests = 0;
    const output = correlate(responses, {
      maxInFlight: 1,
      requestKey: (value: number) => value,
      responseKey: value => value,
    }).apply({ next: async () => ({ done: false, value: ++requests }) });

    try {
      expect((await output.next()).value).toEqual({ request: 1, response: 1 });
      await settleImmediatePulls();
      expect(pulls).toBeLessThanOrEqual(3);
    } finally {
      await output.return?.();
    }
  });

  it('awaits both returns exactly once, combines cleanup errors, and ignores stale pulls', async () => {
    const requestStarted = Promise.withResolvers<void>();
    const responseStarted = Promise.withResolvers<void>();
    const requestPull = Promise.withResolvers<IteratorResult<number>>();
    const responsePull = Promise.withResolvers<IteratorResult<number>>();
    const requestClosing = Promise.withResolvers<void>();
    const responseClosing = Promise.withResolvers<void>();
    const requestClosed = Promise.withResolvers<void>();
    const responseClosed = Promise.withResolvers<void>();
    const requestError = new Error('request cleanup failed');
    const responseError = new Error('response cleanup failed');
    const closeRequest = jasmine.createSpy('closeRequest').and.callFake(async () => {
      requestClosing.resolve();
      await requestClosed.promise;
      throw requestError;
    });
    const closeResponse = jasmine.createSpy('closeResponse').and.callFake(async () => {
      responseClosing.resolve();
      await responseClosed.promise;
      throw responseError;
    });
    const requestKey = jasmine.createSpy('requestKey');
    const responseKey = jasmine.createSpy('responseKey');
    const responses: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => { responseStarted.resolve(); return responsePull.promise; },
          return: closeResponse,
        };
      },
    };
    const output = correlate(responses, { requestKey, responseKey }).apply({
      next: () => { requestStarted.resolve(); return requestPull.promise; },
      return: closeRequest,
    });
    const result = output.next();
    await Promise.all([requestStarted.promise, responseStarted.promise]);

    let finished = false;
    const closing = Promise.allSettled([output.return?.(), output.return?.()]).then(results => {
      finished = true;
      return results;
    });
    try {
      await Promise.all([requestClosing.promise, responseClosing.promise]);
      expect((await result).done).toBeTrue();
      expect(finished).toBeFalse();
      requestClosed.resolve();
      await settleImmediatePulls();
      expect(finished).toBeFalse();
    } finally {
      requestClosed.resolve();
      responseClosed.resolve();
      requestPull.resolve({ done: false, value: 1 });
      responsePull.resolve({ done: false, value: 1 });
    }

    for (const result of await closing) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') {
        expect(result.reason instanceof AggregateError).toBeTrue();
        expect(result.reason.errors).toEqual([requestError, responseError]);
      }
    }
    expect(closeRequest).toHaveBeenCalledTimes(1);
    expect(closeResponse).toHaveBeenCalledTimes(1);
    expect(requestKey).not.toHaveBeenCalled();
    expect(responseKey).not.toHaveBeenCalled();
  });

  it('waits for both sources and reports cleanup failures through pipe', async () => {
    const cleanup = new Error('pipe response cleanup failed');
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const closing = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const source = (side: number): AsyncIterable<number> => ({
      [Symbol.asyncIterator]() {
        const pull = Promise.withResolvers<IteratorResult<number>>();
        return {
          next: () => { started[side].resolve(); return pull.promise; },
          async return() {
            closing[side].resolve();
            await releases[side].promise;
            const done = { done: true as const, value: undefined };
            pull.resolve(done);
            if (side === 1) throw cleanup;
            return done;
          },
        };
      },
    });

    const result = pipe(source(0), correlate(source(1), {
      requestKey: value => value,
      responseKey: value => value,
    }));
    const output = result[Symbol.asyncIterator]();
    const pending = output.next();
    await Promise.all(started.map(signal => signal.promise));
    let finished = false;
    const returning = output.return!().then(
      value => { finished = true; return value; },
      error => { finished = true; return error; },
    );
    try {
      await Promise.all(closing.map(signal => signal.promise));
      expect(finished).toBeFalse();
      releases[0].resolve();
      await settleImmediatePulls();
      expect(finished).toBeFalse();
    } finally {
      for (const release of releases) release.resolve();
    }
    expect(await returning).toBe(cleanup);
    expect((await pending).done).toBeTrue();
  });

  it('preserves the timeout as the cause when upstream cleanup fails', async () => {
    jasmine.clock().install();
    const registered = Promise.withResolvers<void>();
    const responses = pushChannel<number>();
    const cleanup = new Error('request cleanup failed');
    let sent = false;
    const output = correlate(responses, {
      timeout: 10,
      requestKey(value: number) { registered.resolve(); return value; },
      responseKey: value => value,
    }).apply({
      next: async () => {
        if (sent) return { done: true, value: undefined };
        sent = true;
        return { done: false, value: 1 };
      },
      return: async () => { throw cleanup; },
    });
    try {
      const rejection = expectAsync(output.next()).toBeRejectedWith(jasmine.objectContaining({
        cause: jasmine.objectContaining({ message: 'Correlation timed out' }),
        errors: [jasmine.objectContaining({ message: 'Correlation timed out' }), cleanup],
      }));
      await registered.promise;
      jasmine.clock().tick(10);
      await rejection;
    } finally {
      jasmine.clock().uninstall();
      await expectAsync(output.return!()).toBeRejectedWith(jasmine.is(cleanup));
    }
  });

  it('pairs a request and response by key', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: request => request.id,
      responseKey: response => response.id,
    })));
    requests.push({ id: 1 });
    await sleep(5);
    responses.push({ id: 1, body: 'ok' });
    requests.complete();
    responses.complete();
    expect(await values).toEqual([{ request: { id: 1 }, response: { id: 1, body: 'ok' } }]);
  });

  it('retains a response that arrives before its request', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    responses.push({ id: 1 });
    await sleep(5);
    requests.push({ id: 1 });
    requests.complete();
    responses.complete();
    expect(await values).toEqual([{ request: { id: 1 }, response: { id: 1 } }]);
  });

  it('matches interleaved requests and responses by key', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    requests.push({ id: 1 });
    requests.push({ id: 2 });
    await sleep(5);
    responses.push({ id: 2, body: 'second' });
    responses.push({ id: 1, body: 'first' });
    await sleep(5);
    requests.complete();
    responses.complete();
    expect(await values).toEqual([
      { request: { id: 2 }, response: { id: 2, body: 'second' } },
      { request: { id: 1 }, response: { id: 1, body: 'first' } },
    ]);
  });

  it('matches a retained response after the response producer completes', async () => {
    const requests = pushChannel<number>();
    const values = collect(pipe(requests, correlate([1], {
      requestKey: value => value,
      responseKey: value => value,
    })));
    await sleep(0);
    requests.push(1);
    requests.complete();
    expect(await values).toEqual([{ request: 1, response: 1 }]);
  });

  for (const timeout of [undefined, 60_000]) {
    it('fails an unmatched request after response completion with timeout ' + timeout, async () => {
      const requests = pushChannel<number>();
      const values = collect(pipe(requests, correlate([1], {
        requestKey: value => value,
        responseKey: value => value,
        timeout,
      })));
      await sleep(0);
      requests.push(2);
      await expectAsync(values).toBeRejectedWithError('Response source completed with outstanding requests');
      requests.complete();
    }, 1000);
  }

  it('keeps the latest response that arrived before its request', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    responses.push({ id: 1, body: 'stale' });
    responses.push({ id: 1, body: 'fresh' });
    await sleep(5);
    requests.push({ id: 1 });
    await sleep(5);
    requests.complete();
    responses.complete();
    expect(await values).toEqual([
      { request: { id: 1 }, response: { id: 1, body: 'fresh' } },
    ]);
  });

  it('fails on a duplicate outstanding request key', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    requests.push({ id: 1 });
    requests.push({ id: 1 });
    await expectAsync(values).toBeRejectedWithError('Duplicate outstanding correlation key');
    requests.complete();
    responses.complete();
  });

  it('fails a request that exceeds the timeout', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
      timeout: 5,
    })));
    requests.push({ id: 1 });
    await expectAsync(values).toBeRejectedWithError('Correlation timed out');
    requests.complete();
    responses.complete();
  });

  it('clamps timeouts above the platform timer limit', async () => {
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').and.returnValue(0 as any);
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
      timeout: 2_147_483_647 + 10_000,
    })));

    requests.push({ id: 1 });
    await settleImmediatePulls();
    expect(setTimeoutSpy).toHaveBeenCalledWith(jasmine.any(Function), 2_147_483_647);

    requests.complete();
    responses.complete();
    await expectAsync(values).toBeRejectedWithError('Response source completed with outstanding requests');
  });

  it('fails when the response stream ends with pending requests', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    requests.push({ id: 1 });
    await sleep(5);
    responses.complete();
    await expectAsync(values).toBeRejectedWithError('Response source completed with outstanding requests');
    requests.complete();
  });

  it('completes after a pending request is answered once the request stream ends', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    requests.push({ id: 1 });
    await sleep(5);
    requests.complete();
    await sleep(5);
    responses.push({ id: 1, body: 'ok' });
    responses.complete();
    expect(await values).toEqual([
      { request: { id: 1 }, response: { id: 1, body: 'ok' } },
    ]);
  });

  it('completes when the request stream ends with only unmatched early responses', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
    })));
    responses.push({ id: 9 });
    await sleep(5);
    requests.complete();
    await sleep(5);
    responses.complete();
    expect(await values).toEqual([]);
  });

  it('validates options when the operator is created, before acquiring responses', () => {
    const options = { requestKey: (value: { id: number }) => value.id, responseKey: (value: { id: number }) => value.id };
    let acquired = 0;
    const responses: AsyncIterable<{ id: number }> = {
      [Symbol.asyncIterator]() {
        acquired += 1;
        return { next: async () => ({ done: true, value: undefined }) };
      },
    };

    expect(() => correlate(responses, { ...options, timeout: -1 })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, timeout: Infinity })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, timeout: NaN })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, earlyLimit: -1 })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, earlyLimit: 1.5 })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, maxInFlight: 0 })).toThrowError(RangeError);
    expect(() => correlate(responses, { ...options, maxInFlight: Infinity })).toThrowError(RangeError);
    expect(acquired).toBe(0);
  });

  it('bounds unmatched early responses with drop-oldest', async () => {
    const requests = pushChannel<{ id: number | undefined }>();
    const responses = pushChannel<{ id: number | undefined; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
      earlyLimit: 2,
    })));
    responses.push({ id: undefined, body: 'oldest' });
    responses.push({ id: 2, body: 'two' });
    responses.push({ id: 3, body: 'three' });
    await sleep(5);

    // Keys 2 and 3 are retained; undefined was the oldest and was dropped.
    requests.push({ id: 2 });
    requests.push({ id: 3 });
    await sleep(5);
    requests.push({ id: undefined });
    await sleep(5);
    responses.push({ id: undefined, body: 'late' });
    await sleep(5);
    requests.complete();
    responses.complete();

    expect(await values).toEqual([
      { request: { id: 2 }, response: { id: 2, body: 'two' } },
      { request: { id: 3 }, response: { id: 3, body: 'three' } },
      { request: { id: undefined }, response: { id: undefined, body: 'late' } },
    ]);
  });

  it('fails when early responses exceed the limit with the error policy', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
      earlyLimit: 1,
      earlyOverflow: 'error',
    })));
    responses.push({ id: 1 });
    responses.push({ id: 2 });

    await expectAsync(values).toBeRejectedWithError(RangeError, /early response capacity exceeded/);
    requests.complete();
    responses.complete();
  });

  it('does not count an updated early key against the limit', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number; body: string }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: value => value.id,
      responseKey: value => value.id,
      earlyLimit: 1,
    })));
    responses.push({ id: 1, body: 'stale' });
    responses.push({ id: 1, body: 'fresh' });
    await sleep(5);
    requests.push({ id: 1 });
    await sleep(5);
    requests.complete();
    responses.complete();

    expect(await values).toEqual([
      { request: { id: 1 }, response: { id: 1, body: 'fresh' } },
    ]);
  });

  it('fails the output when a key extractor throws', async () => {
    const requests = pushChannel<{ id: number }>();
    const responses = pushChannel<{ id: number }>();
    const values = collect(pipe(requests, correlate(responses, {
      requestKey: () => { throw new Error('bad key'); },
      responseKey: value => value.id,
    })));
    requests.push({ id: 1 });
    await expectAsync(values).toBeRejectedWithError('bad key');
    requests.complete();
    responses.complete();
  });
});
