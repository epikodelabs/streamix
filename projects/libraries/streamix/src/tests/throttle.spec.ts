import { atom, audit, buffer, debounce, delayWhile, DONE, from, iterate, pipe, sample, throttle, type Writable } from '@epikodelabs/streamix';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('throttle', () => {
  it('should emit first value immediately and throttle subsequent values', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();
    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(100)))) {
        output.push(v);
      }
    })();

    subject.next(1); // emitted immediately
    subject.next(2); // suppressed
    await sleep(60); // still within the first window
    subject.next(3); // replaces pending trailing value
    await sleep(70); // window expires, trailing 3 is emitted
    subject.next(4); // emitted immediately in the new window
    subject.dispose();

    await reader;

    expect(output[0]).toBe(1);
    expect(output).toEqual([1, 3, 4]);
  });

  it('does not emit a trailing value when the cooldown stayed empty', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();
    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(40)))) {
        output.push(v);
      }
    })();

    subject.next(1);
    await sleep(60);
    subject.dispose();
    await reader;

    expect(output).toEqual([1]);
  });

  it('flushes only the final value suppressed in a cooldown window', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();
    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(40)))) {
        output.push(v);
      }
    })();

    subject.next(1);
    subject.next(2);
    subject.next(3);
    subject.next(4);
    await sleep(60);
    subject.dispose();
    await reader;

    expect(output).toEqual([1, 4]);
  });

  it('should complete after source completes', async () => {
    const subject: Writable<any> = atom<number>();

    const reader = (async () => {
      for await (const _ of iterate(pipe(subject, throttle<number>(50)))) {
        void _;
      }
    })();

    subject.next(1);
    subject.next(2);
    subject.dispose();

    await reader; // This will resolve when the loop completes.
  });

  it('should forward errors from the source', async () => {
    const subject: Writable<any> = atom<number>();
    let caught: any = null;

    const reader = (async () => {
      try {
        for await (const _ of iterate(pipe(subject, throttle<number>(50)))) {
          void _;
        }
        fail('The promise should have been rejected');
      } catch (err) {
        caught = err;
      }
    })();

    const error = new Error('test error');
    subject.fail(error);

    await reader;

    expect(caught).toBe(error);
  });

  it('should flush the trailing value when the source completes during cooldown', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();
    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(50)))) {
        output.push(v);
      }
    })();

    subject.next(1);
    subject.next(2);
    subject.dispose();

    await reader;

    expect(output).toEqual([1, 2]);
  });

  it('should emit every value when values are spaced beyond duration', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();
    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(20)))) {
        output.push(v);
      }
    })();

    subject.next(1);
    await sleep(30);
    subject.next(2);
    await sleep(30);
    subject.next(3);
    subject.dispose();

    await reader; // Wait for the stream to finish
    expect(output).toEqual([1, 2, 3]); // Assert the final output
  });

  it('should not throttle when duration is 0', async () => {
    const output: number[] = [];
    const subject: Writable<any> = atom<number>();

    const reader = (async () => {
      for await (const v of iterate(pipe(subject, throttle<number>(0)))) {
        output.push(v);
      }
    })();

    await sleep(50);

    subject.next(1);
    subject.next(2);
    subject.next(3);
    
    subject.dispose();
    await reader;

    expect(output).toEqual([1, 2, 3]);
  });

  it('should flush a queued trailing value before the next leading value when the timer has not fired yet', async () => {
    // Control the clock per delivered value. A global call sequence would be
    // consumed by unrelated Date.now callers when the whole suite runs.
    let fakeNow = 0;
    const dateNowSpy = spyOn(Date, 'now').and.callFake(() => fakeNow);
    const output: number[] = [];
    const pending: Array<(result: IteratorResult<number>) => void> = [];
    const source: AsyncIterableIterator<number> = {
      next: () => new Promise<IteratorResult<number>>(resolve => pending.push(resolve)),
      [Symbol.asyncIterator]() { return this; },
    };
    const reader = (async () => {
      for await (const value of iterate(pipe(source, throttle<number>(100)))) output.push(value);
    })();

    const deliver = (value: number) => {
      pending.shift()!({ done: false, value });
    };

    await sleep(0); // the operator requests its first value
    fakeNow = 0;
    deliver(1);
    await sleep(0);
    fakeNow = 50;
    deliver(2);
    await sleep(0);
    fakeNow = 150;
    deliver(3);
    await sleep(0);
    pending.shift()!({ done: true, value: undefined });

    await reader;
    expect(dateNowSpy).toHaveBeenCalled();
    expect(output).toEqual([1, 2, 3]);
  });

  it('should normalize non-Error source failures and clear pending timers', async () => {
    const subject: Writable<any> = atom<number>();

    const reader = (async () => {
      for await (const _ of iterate(pipe(subject, throttle<number>(50)))) {
        void _;
      }
    })();

    subject.next(1);
    subject.next(2);
    subject.fail('boom' as any);

    await expectAsync(reader).toBeRejectedWithError('boom');
  });

  it('should clear a pending timer when downstream stops during cooldown', async () => {
    const subject: Writable<any> = atom<number>();
    const iterator = iterate(pipe(subject, throttle<number>(50)))[Symbol.asyncIterator]();

    subject.next(1);
    expect(await iterator.next()).toEqual({ value: 1, done: false });

    subject.next(2);
    expect(await iterator.return?.()).toEqual({ value: undefined, done: true });

    await sleep(70);
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
  });

  it('does not re-arm the cooldown timer after cancellation', async () => {
    let resolveSecond: ((result: IteratorResult<number>) => void) | undefined;
    let secondRequested = false;
    const source: AsyncIterator<number> & AsyncIterable<number> = {
      next: () => {
        if (!secondRequested) {
          secondRequested = true;
          return Promise.resolve({ done: false as const, value: 1 });
        }
        return new Promise<IteratorResult<number>>(resolve => {
          resolveSecond = resolve;
        });
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    const timerSpy = spyOn(globalThis, 'setTimeout').and.callThrough();
    const output = throttle<number>(1000).apply(source);

    // The leading value is emitted immediately; the loop parks on the
    // second source read while no cooldown timer is armed.
    expect((await output.next()).value).toBe(1);
    expect(secondRequested).toBe(true);

    // Cancel while the second read is parked, then deliver the in-flight
    // value: the loop must observe the cancellation instead of entering
    // the cooldown branch and re-arming a full-duration timer.
    const returned = output.return?.();
    resolveSecond?.({ done: false as const, value: 2 });
    await returned;

    const postCancelTimers = timerSpy.calls
      .allArgs()
      .filter(args => (args[1] as number) >= 1000);
    expect(postCancelTimers.length).toBe(0);

    // Release the parked pull so the loop unwinds.
    resolveSecond?.({ done: true as const, value: undefined });
  });
});

describe('push operator cancellation', () => {
  const predicate = jasmine.createSpy('predicate').and.returnValue(false);
  const operators = [audit<number>(10), buffer<number>(10), debounce<number>(10),
    delayWhile<number>(predicate), sample<number>(10)];

  for (const operator of operators) {
    it(`ignores an upstream value that arrives after cancelling ${operator.name}`, async () => {
      const request = Promise.withResolvers<IteratorResult<number>>();
      const pull = jasmine.createSpy('pull').and.returnValue(request.promise);
      const output = operator.apply({ next: pull, return: async () => DONE });
      const pending = output.next();

      await output.return!();
      request.resolve({ done: false, value: 1 });

      expect(await pending).toEqual(DONE);
      expect(pull).toHaveBeenCalledTimes(1);
      expect(predicate).not.toHaveBeenCalled();
    });
  }
});
