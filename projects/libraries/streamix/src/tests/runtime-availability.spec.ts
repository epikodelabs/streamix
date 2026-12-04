import { atom, derived, NO_INITIAL_VALUE, PendingAtomError, fromIterator } from '../lib/atoms/atom';

describe('runtime value availability and dynamic dependencies', () => {
  it('tracks valueOr across pending, ready, failed and recovered states', () => {
    const input = atom<number | undefined>();
    const display = derived(() => input.valueOr('waiting'));
    try {
      expect(display.value).toBe('waiting');
      input.set(undefined);
      expect(display.value).toBeUndefined();
      input.set(7);
      expect(display.value).toBe(7);
      input.fail(new Error('temporarily unavailable'));
      expect(display.value).toBe('waiting');
      expect(input.peek()).toBe(7);
      input.recover?.();
      expect(display.value).toBe(7);
    } finally {
      display.dispose();
      input.dispose();
    }
  });

  it('evaluates a lazy derived through valueOr and leaves cache probes inert', () => {
    const calculate = jasmine.createSpy('calculate').and.returnValue(3);
    const result = derived<number>(() => calculate());
    try {
      expect(result.hasValue).toBeFalse();
      expect(result.peek()).toBeUndefined();
      expect(calculate).not.toHaveBeenCalled();
      expect(result.valueOr(0)).toBe(3);
      expect(calculate).toHaveBeenCalledTimes(1);
      expect(result.peek()).toBe(3);
    } finally {
      result.dispose();
    }
    expect(result.peek()).toBe(3);
    expect(result.valueOr(0)).toBe(0);
  });

  it('waits for each required atom without treating undefined as unavailable', () => {
    const a = atom<number>(NO_INITIAL_VALUE);
    const b = atom<number | undefined>(NO_INITIAL_VALUE);
    const sum = derived(() => a.value + (b.value ?? 0));
    expect(sum.hasValue).toBeFalse();
    expect(sum.peek()).toBeUndefined();
    a.set(3);
    expect(sum.hasValue).toBeFalse();
    b.set(undefined);
    expect(sum.value).toBe(3);
    sum.dispose(); a.dispose(); b.dispose();
  });

  it('switches branches and drops obsolete subscriptions', () => {
    const select = atom(false);
    const a = atom(2);
    const b = atom<number>(NO_INITIAL_VALUE);
    const result = derived(() => select.value ? b.value : a.value);
    expect(result.value).toBe(2);
    select.set(true);
    // The unobserved derived switches branches lazily on the next read; the
    // new branch has no value yet, so the read reports pending.
    expect(() => result.value).toThrowError(PendingAtomError);
    expect(result.hasValue).toBeFalse();
    expect(result.peek()).toBeUndefined();
    b.set(8);
    expect(result.value).toBe(8);
    a.set(99);
    expect(result.value).toBe(8);
    select.set(false);
    expect(result.value).toBe(99);
    result.dispose(); select.dispose(); a.dispose(); b.dispose();
  });

  it('can recover when a flow produces its first value', async () => {
    let emit!: (value: number) => void;
    const source = {
      async *[Symbol.asyncIterator]() {
        const first = await new Promise<number>(resolve => { emit = resolve; });
        yield first;
      }
    };
    const input = fromIterator(source);
    const doubled = derived(() => input.value * 2);
    expect(doubled.hasValue).toBeFalse();
    expect(doubled.peek()).toBeUndefined();
    const sub = input.subscribe(() => {});
    await Promise.resolve();
    emit(7);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(doubled.value).toBe(14);
    sub(); doubled.dispose(); input.dispose();
  });
});
