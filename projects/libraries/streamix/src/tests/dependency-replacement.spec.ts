import { atom, derived, flow, transaction, __streamixRuntime } from '@epikodelabs/streamix';

const wait = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

describe('atomic dependency replacement', () => {
  it('replaces derived edges when the evaluated branch changes', async () => {
    const condition = atom(true);
    const first = atom(1);
    const second = atom(2);
    const selected = derived(() => condition.value ? first.value : second.value);
    const values: number[] = [];
    const unsubscribe = selected.subscribe(value => values.push(value));
    try {
      expect(selected.value).toBe(1);
      expect(__streamixRuntime.graph.dependencies(selected)).toEqual(new Set([condition, first]));

      condition.set(false);
      expect(selected.value).toBe(2);
      expect(values).toEqual([1, 2]);
      expect(__streamixRuntime.graph.dependencies(selected)).toEqual(new Set([condition, second]));

      // The removed dependency no longer invalidates the derived.
      first.set(10);
      expect(selected.value).toBe(2);
      expect(values).toEqual([1, 2]);
    } finally {
      unsubscribe();
      await selected.dispose();
      await condition.dispose();
      await first.dispose();
      await second.dispose();
    }
  });

  it('keeps derived edges consistent across a transaction with a mid-read', async () => {
    const condition = atom(true);
    const first = atom(1);
    const second = atom(2);
    const selected = derived(() => condition.value ? first.value : second.value);
    const values: number[] = [];
    const unsubscribe = selected.subscribe(value => values.push(value));
    try {
      transaction(() => {
        condition.set(false);
        expect(selected.value).toBe(2);
        second.set(5);
      });

      expect(values).toEqual([1, 5]);
      expect(__streamixRuntime.graph.dependencies(selected)).toEqual(new Set([condition, second]));
    } finally {
      unsubscribe();
      await selected.dispose();
      await condition.dispose();
      await first.dispose();
      await second.dispose();
    }
  });

  it('stops restarting a flow from a dependency dropped during setup', async () => {
    const condition = atom(true);
    const first = atom(1);
    const second = atom(2);
    let starts = 0;
    const selected = flow(signal => {
      starts++;
      const chosen = condition.value ? first : second;
      chosen.value;
      return (async function* () {
        yield chosen.value;
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      })();
    });
    const unsubscribe = selected.subscribe(() => {});
    try {
      await wait();
      expect(starts).toBe(1);

      condition.set(false);
      await wait();
      expect(starts).toBe(2);

      // `first` was released by the restarted source.
      first.set(10);
      await wait();
      expect(starts).toBe(2);

      // `second` is still watched.
      second.set(20);
      await wait();
      expect(starts).toBe(3);
    } finally {
      unsubscribe();
      await selected.dispose();
      await condition.dispose();
      await first.dispose();
      await second.dispose();
    }
  });
});
