export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of source) values.push(value);
  return values;
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * A source that counts its iterator closes, paired with a source whose
 * iterator throws while being created. Factories must close the first when the
 * second fails during startup.
 */
export function startupFailureSources(message = 'startup boom'): {
  state: { closed: number };
  first: AsyncIterable<number>;
  second: AsyncIterable<number>;
} {
  const state = { closed: 0 };
  const first: AsyncIterable<number> = {
    [Symbol.asyncIterator]: (): AsyncIterator<number> => ({
      next: async (): Promise<IteratorResult<number, undefined>> => ({ done: true, value: undefined }),
      return: async (): Promise<IteratorResult<number, undefined>> => {
        state.closed++;
        return { done: true, value: undefined };
      },
    }),
  };
  const second: AsyncIterable<number> = {
    [Symbol.asyncIterator](): AsyncIterator<number> {
      throw new Error(message);
    },
  };
  return { state, first, second };
}
