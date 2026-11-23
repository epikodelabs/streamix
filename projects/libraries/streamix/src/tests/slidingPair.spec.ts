import {from, pipe, slidingPair, iterate} from '@epikodelabs/streamix';

describe('slidingPair', () => {
  it('should emit pairs of consecutive values', async () => {
    const atom = pipe(from([1, 2, 3, 4]), slidingPair());

    const results: [number, number | undefined][] = [];
    for await (const value of iterate(atom)) {
      results.push(value);
    }

    expect(results).toEqual([
      [1, undefined],
      [2, 1],
      [3, 2],
      [4, 3]
    ]);
  });

  it('pairs each value with the immediately preceding value by identity', async () => {
    const first = { id: 1 };
    const second = { id: 2 };
    const third = { id: 3 };
    const atom = pipe(from([first, second, third]), slidingPair());

    const results: [{ id: number }, { id: number } | undefined][] = [];
    for await (const value of iterate(atom)) {
      results.push(value);
    }

    expect(results).toEqual([
      [first, undefined],
      [second, first],
      [third, second],
    ]);
    expect(results[1][1]).toBe(first);
    expect(results[2][1]).toBe(second);
  });

  it('should handle a stream with a single value', async () => {
    const atom = pipe(from([1]), slidingPair());

    const results: [number, number | undefined][] = [];
    for await (const value of iterate(atom)) {
      results.push(value);
    }

    expect(results).toEqual([[1, undefined]]);
  });

  it('should handle an empty stream', async () => {
    const atom = pipe(from([]), slidingPair());

    const results: [number, number | undefined][] = [];
    for await (const value of iterate(atom)) {
      results.push(value);
    }

    expect(results).toEqual([]);
  });
});
