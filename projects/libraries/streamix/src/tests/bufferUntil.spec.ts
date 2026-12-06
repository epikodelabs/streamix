import { atom, bufferUntil, from, iterate, pipe, type SourceCapabilities } from '@epikodelabs/streamix';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const waitTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("bufferUntil", () => {
  it('delivers the final buffer before notifier cleanup settles', async () => {
    const notifier = atom();
    const cleanup = Promise.withResolvers<IteratorResult<unknown>>();
    const started = Promise.withResolvers<void>();
    Object.defineProperty(notifier, Symbol.asyncIterator, { value: () => ({
      next: () => new Promise(() => {}),
      return: () => { started.resolve(); return cleanup.promise; },
    }) });
    const result = pipe([7], bufferUntil(notifier));
    const iterator = result[Symbol.asyncIterator]();
    const pending = iterator.next();
    try {
      await started.promise;
      expect(await Promise.race([pending, sleep(100).then(() => 'pending')]))
        .toEqual({ done: false, value: [7] });
    } finally {
      cleanup.resolve({ done: true, value: undefined });
      await result.dispose();
      await notifier.dispose();
    }
  });

  it("flushes buffered values whenever the notifier emits", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const results: number[][] = [];
    const buffered = pipe(source, bufferUntil(notifier));

    const completed = (async () => {
      for await (const value of iterate(buffered)) {
        results.push(value);
      }
    })();

    source.next(1);
    source.next(2);
    notifier.next();

    source.next(3);
    notifier.next();

    source.next(4);
    source.dispose();

    await waitTick();
    await completed;

    expect(results.length).toBe(3);
    expect(results[0]).toEqual([1, 2]);
    expect(results[1]).toEqual([3]);
    expect(results[2]).toEqual([4]);
  });

  it("does emit the final buffer", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const results: number[][] = [];
    const buffered = pipe(source, bufferUntil(notifier));

    const completed = (async () => {
      for await (const value of iterate(buffered)) {
        results.push(value);
      }
    })();

    source.next(1);
    source.dispose();

    await waitTick();
    await completed;

    expect(results).toEqual([[1]]);
  });

  it("keeps buffering after the notifier completes and flushes on source completion", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const results: number[][] = [];
    const buffered = pipe(source, bufferUntil(notifier));

    const completed = (async () => {
      for await (const value of iterate(buffered)) {
        results.push(value);
      }
    })();

    source.next(1);
    notifier.dispose();
    await waitTick();

    source.next(2);
    source.dispose();

    await waitTick();
    await completed;

    expect(results).toEqual([[1, 2]]);
  });

  it("does not emit empty buffers when notifier emits with an empty buffer", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const results: number[][] = [];
    const buffered = pipe(source, bufferUntil(notifier));

    const completed = (async () => {
      for await (const value of iterate(buffered)) {
        results.push(value);
      }
    })();

    notifier.next();

    source.next(1);
    notifier.next();

    source.dispose();

    await waitTick();
    await completed;

    expect(results).toEqual([[1]]);
  });

  it("propagates notifier errors", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const buffered = pipe(source, bufferUntil(notifier));

    let error: any;
    const completed = (async () => {
      try {
        for await (const _ of iterate(buffered)) {
          void _;
        }
      } catch (e) {
        error = e;
      }
    })();

    notifier.fail(new Error("NOTIFIER"));
    await waitTick();
    await completed;

    expect(error).toEqual(jasmine.any(Error));
    expect((error as Error).message).toBe("NOTIFIER");
  });

  it("propagates source errors and cancels the notifier iterator", async () => {
    const source = atom<number>();
    const notifier = atom<void>();

    let returnCalls = 0;
    const originalAsyncIterator = (notifier as any)[Symbol.asyncIterator].bind(notifier);
    (notifier as any)[Symbol.asyncIterator] = () => {
      const it = originalAsyncIterator();
      const originalReturn = it.return?.bind(it);
      if (originalReturn) {
        it.return = (...args: any[]) => {
          returnCalls += 1;
          return originalReturn(...args);
        };
      }
      return it;
    };

    const buffered = pipe(source, bufferUntil(notifier));

    let error: any;
    const completed = (async () => {
      try {
        for await (const _ of iterate(buffered)) {
          void _;
        }
      } catch (e) {
        error = e;
      }
    })();

    source.fail(new Error("SOURCE"));
    await waitTick();
    await completed;

    expect(error).toEqual(jasmine.any(Error));
    expect((error as Error).message).toBe("SOURCE");
    expect(returnCalls).toBeGreaterThanOrEqual(1);
  });

  it("cancels source and notifier iterators when downstream returns", async () => {
    const source = atom<number>();
    const notifier = atom<void>();

    let sourceReturnCalls = 0;
    const originalSourceAsyncIterator = (source as any)[Symbol.asyncIterator].bind(source);
    (source as any)[Symbol.asyncIterator] = () => {
      const it = originalSourceAsyncIterator();
      const originalReturn = it.return?.bind(it);
      if (originalReturn) {
        it.return = (...args: any[]) => {
          sourceReturnCalls += 1;
          return originalReturn(...args);
        };
      }
      return it;
    };

    let notifierReturnCalls = 0;
    const originalNotifierAsyncIterator = (notifier as any)[Symbol.asyncIterator].bind(notifier);
    (notifier as any)[Symbol.asyncIterator] = () => {
      const it = originalNotifierAsyncIterator();
      const originalReturn = it.return?.bind(it);
      if (originalReturn) {
        it.return = (...args: any[]) => {
          notifierReturnCalls += 1;
          return originalReturn(...args);
        };
      }
      return it;
    };

    const buffered = pipe(source, bufferUntil(notifier));
    const it = iterate(buffered)[Symbol.asyncIterator]();

    await sleep(50);

    source.next(1);
    notifier.next();
    await waitTick();

    const r1 = await it.next();
    expect(r1.done).toBe(false);
    expect(r1.value).toEqual([1]);

    void it.return?.();
    await waitTick();

    expect(sourceReturnCalls).toBeGreaterThanOrEqual(1);
    expect(notifierReturnCalls).toBeGreaterThanOrEqual(1);
  });

  it("discards a pending buffer when downstream returns", async () => {
    const source = atom<number>();
    const notifier = atom<void>();
    const buffered = pipe(source, bufferUntil(notifier));
    const iterator = iterate(buffered)[Symbol.asyncIterator]();

    const pending = iterator.next();
    await waitTick();
    source.next(1);
    await waitTick();

    expect(await iterator.return?.()).toEqual({ value: undefined, done: true });
    expect(await pending).toEqual({ value: undefined, done: true });

    notifier.next();
    await waitTick();
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    await source.dispose();
    await notifier.dispose();
  });

  it("supports synchronous helper inspection and flushing", async () => {
    const iterator = bufferUntil(from([true])).apply(iterate(from([1, 2]))[Symbol.asyncIterator]()) as AsyncIterator<number[]> & SourceCapabilities<number[]>;

    expect(iterator.hasBufferedEvents?.()).toBeFalse();
    await waitTick();

    expect(iterator.pollSync?.()).toEqual({ status: 'available', result: { value: [1, 2], done: false } });
    expect(iterator.pollSync?.()).toEqual({ status: 'available', result: { value: undefined, done: true } });
    expect(iterator.hasBufferedEvents?.()).toBeFalse();
    expect(iterator.isTerminal?.()).toBeTrue();
  });

  it("reports empty completion separately from buffered events", async () => {
    const iterator = bufferUntil(from([])).apply(from<number>([])[Symbol.asyncIterator]()) as AsyncIterator<number[]> & SourceCapabilities<number[]>;

    expect(iterator.pollSync?.()).toEqual({ status: 'available', result: { value: undefined, done: true } });
    expect(iterator.hasBufferedEvents?.()).toBeFalse();
    expect(iterator.isTerminal?.()).toBeTrue();
    expect(await iterator.next()).toEqual({ value: undefined, done: true });
    await iterator.return?.();
    expect(iterator.hasBufferedEvents?.()).toBeFalse();
  });
});
