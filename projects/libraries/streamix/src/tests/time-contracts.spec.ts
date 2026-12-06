import { atom, audit, buffer, delay, iterate, pipe, sample } from '@epikodelabs/streamix';

const microtasks = async (rounds = 8): Promise<void> => {
  for (let index = 0; index < rounds; index++) await Promise.resolve();
};

/**
 * Attaches a handler and reports whether the promise settled after the current
 * microtask queue drained. Used to assert that an operator is still waiting on
 * a timer instead of emitting early.
 */
async function settledNow<T>(promise: Promise<T>): Promise<boolean> {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await microtasks();
  return settled;
}

describe('time-based operator contracts', () => {
  beforeEach(() => jasmine.clock().install());
  afterEach(() => jasmine.clock().uninstall());

  describe('buffer', () => {
    it('flushes at the period and never emits an empty window', async () => {
      const source = atom<number>();
      const output = iterate(pipe(source, buffer(100)))[Symbol.asyncIterator]();

      const first = output.next();
      await microtasks();
      source.next(1);
      await microtasks();
      expect(await settledNow(first)).toBeFalse();

      jasmine.clock().tick(100);
      await microtasks();
      expect(await first).toEqual({ value: [1], done: false });

      const second = output.next();
      await microtasks();
      jasmine.clock().tick(100);
      await microtasks();
      expect(await settledNow(second)).toBeFalse();

      source.next(2);
      await microtasks();
      jasmine.clock().tick(100);
      await microtasks();
      expect(await second).toEqual({ value: [2], done: false });

      await source.dispose();
      await microtasks();
      expect(await output.next()).toEqual({ value: undefined, done: true });
    });

    it('flushes the pending buffer immediately when the source completes', async () => {
      const source = atom<number>();
      const output = iterate(pipe(source, buffer(1000)))[Symbol.asyncIterator]();

      const first = output.next();
      await microtasks();
      source.next(1);
      await microtasks();
      expect(await settledNow(first)).toBeFalse();

      await source.dispose();
      await microtasks();
      expect(await first).toEqual({ value: [1], done: false });
      expect(await output.next()).toEqual({ value: undefined, done: true });
    });
  });

  describe('delay', () => {
    it('holds each value for the duration and delivers serially', async () => {
      let index = 0;
      const values = [1, 2];
      const source: AsyncIterableIterator<number> = {
        next: async () => index < values.length
          ? { value: values[index++], done: false as const }
          : { value: undefined, done: true as const },
        [Symbol.asyncIterator]() { return this; },
      };
      const output = iterate(pipe(source, delay<number>(100)))[Symbol.asyncIterator]();

      const first = output.next();
      await microtasks();
      expect(await settledNow(first)).toBeFalse();
      jasmine.clock().tick(100);
      await microtasks();
      expect(await first).toEqual({ value: 1, done: false });

      const second = output.next();
      await microtasks();
      expect(await settledNow(second)).toBeFalse();
      jasmine.clock().tick(100);
      await microtasks();
      expect(await second).toEqual({ value: 2, done: false });

      expect(await output.next()).toEqual({ value: undefined, done: true });
    });

    it('drops a held value when the consumer cancels', async () => {
      const source: AsyncIterableIterator<number> = {
        next: async () => ({ value: 1, done: false as const }),
        [Symbol.asyncIterator]() { return this; },
      };
      const output = iterate(pipe(source, delay<number>(100)))[Symbol.asyncIterator]();

      const pending = output.next();
      await microtasks();
      expect(await settledNow(pending)).toBeFalse();

      await output.return?.();
      jasmine.clock().tick(100);
      await microtasks();

      expect(await pending).toEqual({ value: undefined, done: true });
      expect(await output.next()).toEqual({ value: undefined, done: true });
    });
  });

  describe('audit', () => {
    it('emits the latest value at the duration and flushes it on completion', async () => {
      const source = atom<number>();
      const output = iterate(pipe(source, audit(100)))[Symbol.asyncIterator]();

      const first = output.next();
      await microtasks();
      source.next(1);
      source.next(2);
      await microtasks();
      expect(await settledNow(first)).toBeFalse();

      jasmine.clock().tick(100);
      await microtasks();
      expect(await first).toEqual({ value: 2, done: false });

      const second = output.next();
      await microtasks();
      source.next(3);
      await microtasks();
      expect(await settledNow(second)).toBeFalse();

      await source.dispose();
      await microtasks();
      expect(await second).toEqual({ value: 3, done: false });
      expect(await output.next()).toEqual({ value: undefined, done: true });
    });
  });

  describe('sample', () => {
    it('samples on the fixed interval and flushes the last value on completion', async () => {
      const source = atom<number>();
      const output = iterate(pipe(source, sample(100)))[Symbol.asyncIterator]();

      const first = output.next();
      await microtasks();
      source.next(1);
      source.next(2);
      await microtasks();
      expect(await settledNow(first)).toBeFalse();

      jasmine.clock().tick(100);
      await microtasks();
      expect(await first).toEqual({ value: 2, done: false });

      const second = output.next();
      await microtasks();
      source.next(3);
      await microtasks();
      expect(await settledNow(second)).toBeFalse();

      await source.dispose();
      await microtasks();
      expect(await second).toEqual({ value: 3, done: false });
      expect(await output.next()).toEqual({ value: undefined, done: true });
    });
  });
});
