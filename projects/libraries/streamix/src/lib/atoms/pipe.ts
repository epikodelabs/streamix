import { __streamixPipeline } from '../runtime/introspection-hooks';
import { isAsyncIterable, isAtomLike, isIterable } from "../utils/helpers";
import { flow, NO_INITIAL_VALUE, trackDependencies, type Readable } from "./atom";
import { getProducerCompletion } from "./delivery";
import { isPromiseLike, type MaybePromise, type Operator } from "./operator";
import { getCurrentScope, setCurrentScope } from "./scope";
import { COMPLETED_REPLAY, REPLAY_ITERATOR } from './replay';

/**
 * Anything that can be used as the source of an atom pipeline.
 */
export type PipeInput<T = any> =
  | Readable<T>
  | AsyncIterable<T>
  | Iterable<T>
  | MaybePromise<T>
  | T;




/**
 * Normalizes a supported source into an async iterable.
 */
export function toAsyncIterable<T>(source: PipeInput<T>): AsyncIterable<T> {
  if (isAtomLike(source)) {
    return source as AsyncIterable<T>;
  }

  if (isAsyncIterable(source)) {
    return source;
  }

  if (isIterable(source)) {
    return (async function* () {
      for (const item of source as Iterable<T>) {
        yield item;
      }
    })();
  }

  if (isPromiseLike(source)) {
    return (async function* () {
      const resolved = await source;
      if (isAtomLike(resolved)) {
        for await (const item of toAsyncIterable(resolved)) {
          yield item;
        }
        return;
      }
      if (isAsyncIterable(resolved)) {
        for await (const item of resolved) {
          yield item;
        }
        return;
      }
      yield resolved;
    })();
  }

  return (async function* () {
    yield source;
  })();
}

function combineAtoms<T extends unknown[]>(sources: Readable<any>[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const values = sources.map((s) => s.value);
      const queue: T[] = [];
      const pulls: Array<(value: IteratorResult<T>) => void> = [];
      let pending = values.filter(value => value === NO_INITIAL_VALUE).length;
      let done = false;

      const subs = sources.map((s, i) => {
        // `values` already snapshots every source synchronously. Readable
        // subscriptions replay that same current value, so suppress only the
        // synchronous subscription replay here and keep future emissions.
        let subscribing = true;
        const subscription = s.subscribe((v) => {
          if (done) return;
          if (values[i] === NO_INITIAL_VALUE && v !== NO_INITIAL_VALUE) pending--;
          if (values[i] !== NO_INITIAL_VALUE && v === NO_INITIAL_VALUE) pending++;
          values[i] = v;
          if (subscribing || pending > 0) return;

          const emitted = values.slice() as T;
          const resolveNext = pulls.shift();
          if (resolveNext) {
            resolveNext({ value: emitted, done: false });
          } else {
            queue.push(emitted);
          }
        });
        subscribing = false;
        return subscription;
      });

      return {
        async next() {
          if (done) return { value: undefined, done: true } as IteratorResult<T>;
          if (queue.length > 0) {
            return { value: queue.shift()!, done: false };
          }
          return new Promise<IteratorResult<T>>((resolve) => {
            pulls.push(resolve);
          });
        },
        return() {
          if (done) return Promise.resolve({ value: undefined, done: true } as IteratorResult<T>);
          done = true;
          for (const resolve of pulls.splice(0)) resolve({ value: undefined, done: true });
          queue.length = 0;
          subs.forEach((s) => s());
          return Promise.resolve({ value: undefined, done: true } as IteratorResult<T>);
        },
      };
    },
  };
}

/**
 * Builds an atom pipeline from a supported source.
 *
 * Applies a chain of operators to a single {@link PipeInput} and lands the
 * result back into an atom.
 *
 * ```ts
 * const evens = pipe(
 *   range(1, 20),
 *   filter(n => n % 2 === 0),
 *   map(n => n * 10)
 * );
 * ```
 *
 * You can also pass a tuple of atoms to combine them into a single atom whose
 * values are tuples:
 *
 * ```ts
 * const combined = pipe([atom(1), atom('hello')]); // Readable<[number, string]>
 * ```
 *
 * Up to 16 operators are fully typed via overloads. Beyond 16 operators, TypeScript
 * falls back to the generic signature and the result type becomes `Readable<any>`.
 *
 * @returns A new {@link Readable} that emits the transformed values.
 */
export function pipe<T extends readonly unknown[]>(sources: [...{ [K in keyof T]: Readable<T[K]> }]): Readable<T>;
export function pipe<T>(source: PipeInput<T>): Readable<T>;
export function pipe<T, A>(source: PipeInput<T>, op1: Operator<T, A>): Readable<A>;
export function pipe<T, A, B>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>): Readable<B>;
export function pipe<T, A, B, C>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>): Readable<C>;
export function pipe<T, A, B, C, D>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>): Readable<D>;
export function pipe<T, A, B, C, D, E>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>): Readable<E>;
export function pipe<T, A, B, C, D, E, F>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>): Readable<F>;
export function pipe<T, A, B, C, D, E, F, G>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>): Readable<G>;
export function pipe<T, A, B, C, D, E, F, G, H>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>): Readable<H>;
export function pipe<T, A, B, C, D, E, F, G, H, I>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>): Readable<I>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>): Readable<J>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>): Readable<K>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K, L>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>, op12: Operator<K, L>): Readable<L>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K, L, M>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>, op12: Operator<K, L>, op13: Operator<L, M>): Readable<M>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K, L, M, N>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>, op12: Operator<K, L>, op13: Operator<L, M>, op14: Operator<M, N>): Readable<N>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K, L, M, N, O>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>, op12: Operator<K, L>, op13: Operator<L, M>, op14: Operator<M, N>, op15: Operator<N, O>): Readable<O>;
export function pipe<T, A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, P>(source: PipeInput<T>, op1: Operator<T, A>, op2: Operator<A, B>, op3: Operator<B, C>, op4: Operator<C, D>, op5: Operator<D, E>, op6: Operator<E, F>, op7: Operator<F, G>, op8: Operator<G, H>, op9: Operator<H, I>, op10: Operator<I, J>, op11: Operator<J, K>, op12: Operator<K, L>, op13: Operator<L, M>, op14: Operator<M, N>, op15: Operator<N, O>, op16: Operator<O, P>): Readable<P>;
export function pipe<T>(source: PipeInput<T>, ...ops: Operator[]): Readable<any>;
export function pipe(
  source: PipeInput<any>,
  ...ops: Operator[]
): Readable<any> {
  let iterable: AsyncIterable<any>;
  const previousScope = getCurrentScope();

  try {
    if (Array.isArray(source) && source.every(isAtomLike)) {
      iterable = combineAtoms(source as Readable<any>[]);
    } else {
      iterable = toAsyncIterable(source as PipeInput<any>);
    }

    let iterator: AsyncIterator<any> = iterable[Symbol.asyncIterator]();

    for (const op of ops) {
      let newIterator: AsyncIterator<any>;
      const { dependencies } = trackDependencies(() => {
        newIterator = op.apply(iterator);
      });
      if (dependencies.size > 0) {
        throw new Error("Operators cannot be stateful and depend on other atoms.");
      }
      iterator = newIterator!;
    }

    const resultIterable: AsyncIterable<any> = {
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };

    const result = flow(resultIterable);
    // The landing atom is terminal after completion. Ask the replay operator
    // for a fresh cache reader instead of iterating the completed atom, which
    // now keeps its last value instead of disposing.
    const replayIndex = ops.findLastIndex(op => COMPLETED_REPLAY in op);
    if (replayIndex >= 0) {
      Object.defineProperty(result, REPLAY_ITERATOR, {
        value: () => {
          if (!result.disposed && getProducerCompletion(result)?.completed !== true) return undefined;
          let replay = (ops[replayIndex] as any)[COMPLETED_REPLAY]() as AsyncIterator<any> | undefined;
          if (!replay) return undefined;
          for (const op of ops.slice(replayIndex + 1)) replay = op.apply(replay);
          return Object.assign(replay, { [Symbol.asyncIterator]() { return this; } });
        },
      });
    }
    __streamixPipeline(result, [source, ...ops]);
    return result;
  } finally {
    setCurrentScope(previousScope);
  }
}
