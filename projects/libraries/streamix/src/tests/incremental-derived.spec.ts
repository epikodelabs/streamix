import { atom, derived } from '@epikodelabs/streamix';
import {
  incrementalDerived,
  RECOMPUTE,
  type IncrementalStrategy,
} from '../lib/atoms/incremental';

function sorted(values: readonly number[]): number[] {
  return [...values].sort((left, right) => left - right);
}

/** Inserts one value into an already-sorted array. */
function insert(values: readonly number[], value: number): number[] {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return [...values.slice(0, low), value, ...values.slice(low)];
}

function sortedListStrategy(): IncrementalStrategy<readonly number[], number[]> & {
  computes: number;
  updates: number;
} {
  const strategy = {
    computes: 0,
    updates: 0,
    compute(values: readonly number[]) {
      strategy.computes++;
      return sorted(values);
    },
    update(
      previous: number[],
      previousInput: readonly number[],
      nextInput: readonly number[],
    ): number[] | typeof RECOMPUTE {
      // Only single-element appends and prepends are describable; every other
      // change (including replacement or a reorder) falls back to compute.
      if (nextInput.length === previousInput.length + 1) {
        if (previousInput.every((value, index) => nextInput[index] === value)) {
          strategy.updates++;
          return insert(previous, nextInput[nextInput.length - 1]);
        }
        if (previousInput.every((value, index) => nextInput[index + 1] === value)) {
          strategy.updates++;
          return insert(previous, nextInput[0]);
        }
      }
      return RECOMPUTE;
    },
  };
  return strategy;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('incremental derived spike', () => {
  it('matches whole-value recomputation across randomized describable and arbitrary changes', () => {
    const strategy = sortedListStrategy();
    const source = atom<readonly number[]>([]);
    const incremental = incrementalDerived(() => source.value, strategy);
    const baseline = derived(() => sorted(source.value));
    const random = seededRandom(0x5eed);

    let current: readonly number[] = [];
    for (let step = 0; step < 250; step++) {
      const mutation = random();
      if (mutation < 0.35 || current.length === 0) {
        current = [...current, Math.floor(random() * 100) - 50];
      } else if (mutation < 0.7) {
        current = [Math.floor(random() * 100) - 50, ...current];
      } else if (mutation < 0.9) {
        const index = Math.floor(random() * current.length);
        current = [...current.slice(0, index), ...current.slice(index + 1)];
      } else {
        // An arbitrary replacement is not describable and must recompute.
        current = Array.from(
          { length: Math.floor(random() * 12) },
          () => Math.floor(random() * 100) - 50,
        );
      }

      source.set(current);
      expect(incremental.value).toEqual(baseline.value);
    }

    expect(strategy.updates).toBeGreaterThan(0);
    expect(strategy.computes).toBeGreaterThan(0);
    source.dispose();
    incremental.dispose();
    baseline.dispose();
  });

  it('uses whole-value computation when no update strategy is provided', () => {
    const source = atom([3, 1, 2]);
    let computes = 0;
    const value = incrementalDerived(() => source.value, {
      compute(input) {
        computes++;
        return sorted(input);
      },
    });

    expect(value.value).toEqual([1, 2, 3]);
    source.set([5, 4]);
    expect(value.value).toEqual([4, 5]);
    expect(computes).toBe(2);
    source.dispose();
    value.dispose();
  });
});
