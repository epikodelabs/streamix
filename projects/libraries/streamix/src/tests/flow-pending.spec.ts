import { atom, flow } from '@epikodelabs/streamix';

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('flow pending dependencies', () => {
  it('waits for a synchronously read uninitialized atom without failing', async () => {
    const dependency = atom<number>();
    const source = flow(() => [dependency.value * 2]);
    const seen: number[] = [];
    const errors: unknown[] = [];
    const stopErrors = source.onError(error => errors.push(error));
    const stop = source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(errors).toEqual([]);
      expect(seen).toEqual([]);

      dependency.set(5);
      await wait(20);

      expect(errors).toEqual([]);
      expect(seen).toEqual([10]);
    } finally {
      stop();
      stopErrors();
      source.dispose();
      dependency.dispose();
    }
  });

  it('observes dependencies before surfacing a synchronous setup failure', async () => {
    const dependency = atom(0);
    const source = flow(() => {
      const value = dependency.value;
      if (value === 0) throw new Error('setup failed');
      return [value];
    });
    const seen: number[] = [];
    const errors: unknown[] = [];
    const stopErrors = source.onError(error => errors.push(error));
    const stop = source.subscribe(value => seen.push(value));

    try {
      await wait(10);
      expect(errors.map(error => (error as Error).message)).toEqual(['setup failed']);
      expect(seen).toEqual([]);

      dependency.set(5);
      await wait(20);
      expect(source.error).toBeUndefined();
      expect(seen).toEqual([5]);
    } finally {
      stop();
      stopErrors();
      source.dispose();
      dependency.dispose();
    }
  });
});
