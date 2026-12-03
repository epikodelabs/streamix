import { pushChannel } from "../primitives/push-channel";
import { __streamixPipeline } from '../runtime/introspection-hooks';
import { isAsyncIterable, isAtomLike, isIterable } from "../utils/helpers";
import { flow, NO_INITIAL_VALUE, trackDependencies, type Readable } from "./atom";
import { BOUNDED_ITERATION, enableBoundedIteration, getProducerCompletion } from "./delivery";
import { DONE, isPromiseLike, type MaybePromise, type Operator } from "./operator";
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

/**
 * Opens one iterator per source, rolling back partial setup.
 *
 * A source that throws while its iterator is being created must not strand the
 * iterators opened before it: downstream factories would otherwise leak
 * subscriptions and resource-opening sources. Teardown is initiated
 * synchronously and its failures ignored so the original startup error is the
 * one the consumer observes.
 */
export function openIterators<T>(sources: readonly PipeInput<T>[]): AsyncIterator<T>[] {
  const iterators: AsyncIterator<T>[] = [];
  try {
    for (const source of sources) {
      iterators.push(toAsyncIterable(source)[Symbol.asyncIterator]() as AsyncIterator<T>);
    }
    return iterators;
  } catch (error) {
    for (const iterator of iterators) {
      try { void Promise.resolve(iterator.return?.()).catch(() => {}); }
      catch { /* Preserve the startup error. */ }
    }
    throw error;
  }
}

function combineAtoms<T extends unknown[]>(sources: Readable<unknown>[]): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      const values: unknown[] = new Array(sources.length);
      const initialized: boolean[] = new Array(sources.length).fill(false);
      const terminated: boolean[] = new Array(sources.length).fill(false);
      const channel = pushChannel<T>({ replayFailure: true });
      let pending = sources.length;
      let remaining = sources.length;
      let started = false;
      let subscribing = true;
      let done = sources.length === 0;
      const teardowns: Array<() => void> = [];

      const unsubscribe = (teardown: () => void) => {
        try { teardown(); } catch { /* Teardown failure cannot reopen the iterator. */ }
      };
      const release = () => {
        for (const teardown of teardowns.splice(0)) unsubscribe(teardown);
      };
      const addTeardown = (teardown: (() => void) | undefined) => {
        if (!teardown) return;
        if (done) unsubscribe(teardown);
        else teardowns.push(teardown);
      };
      const fail = (error: unknown) => {
        if (done) return;
        done = true;
        channel.fail(error);
        release();
      };
      const finish = () => {
        if (done) return;
        done = true;
        channel.complete();
        release();
      };
      const failIfErrored = (source: Readable<unknown>): boolean => {
        const error = source.error;
        if (error === undefined) return false;
        fail(error);
        return true;
      };
      // A source that terminates without ever producing a value makes a full
      // tuple impossible; complete instead of leaving pending pulls hanging.
      const watchTermination = (source: Readable<unknown>, index: number) => {
        const completion = getProducerCompletion(source);
        const terminate = () => {
          if (done || terminated[index] || failIfErrored(source)) return;
          terminated[index] = true;
          remaining--;
          if (!initialized[index] || (!subscribing && remaining === 0)) finish();
        };
        if (source.disposed) {
          terminate();
          return;
        }
        addTeardown(completion?.onComplete(terminate));
        if (!done && !terminated[index]) addTeardown(completion?.onDispose?.(terminate));
      };

      const emitTuple = () => {
        channel.push(values.slice() as T);
      };

      const updateValue = (index: number, value: unknown) => {
        if (value === NO_INITIAL_VALUE) {
          if (initialized[index]) {
            initialized[index] = false;
            pending++;
            values[index] = undefined;
          }
          return;
        }
        if (!initialized[index]) {
          initialized[index] = true;
          pending--;
        }
        values[index] = value;
      };

      const start = () => {
        started = true;
        for (let index = 0; index < sources.length && !done; index += 1) {
          const source = sources[index];
          if (failIfErrored(source)) break;
          if (source.disposed) {
            // A retained undefined is a valid final emission.
            if (source.hasValue) updateValue(index, source.safeValue);
          } else {
            try {
              // Reading computes a lazy derived and tracks its initial readiness.
              updateValue(index, source.value);
            } catch (error) {
              if (source.error !== undefined || source.hasValue !== false) throw error;
            }
          }
          watchTermination(source, index);
        }

        for (let index = 0; index < sources.length && !done; index += 1) {
          if (terminated[index]) continue;
          const source = sources[index];
          addTeardown(source.subscribe(value => {
            if (done) return;
            updateValue(index, value);
            if (!subscribing && pending === 0) emitTuple();
          }));
          if (!done) addTeardown(source.onError?.(fail));
        }
        // Replay callbacks populate the same snapshot, so emit only once after setup.
        subscribing = false;
        if (!done && pending === 0) emitTuple();
        if (remaining === 0) finish();
      };

      return {
        async next() {
          if (!started && !done) {
            try { start(); } catch (error) { fail(error); }
          }
          const polled = channel.pollSync();
          if (polled.status === "available") return polled.result;
          if (done) return DONE;
          return channel.next();
        },
        return() {
          finish();
          return channel.return();
        },
      };
    },
  };
}

/**
 * Builds an atom pipeline from a supported source.
 *
 * Applies a chain of operators to a single {@link PipeInput} and lands the
 * result back into an atom. Source acquisition and operator application occur
 * only when the result activates. The resulting Flow shares one producer
 * across its consumers.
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
  const creationScope = getCurrentScope();

  // Install only when the Flow activates, not when its definition is created.
  const build = (open: () => AsyncIterator<any>, operators: readonly Operator[]): AsyncIterator<any> => {
    const activationScope = getCurrentScope();
    setCurrentScope(creationScope);
    let iterator: AsyncIterator<any> | undefined;
    const closeRejected = (target: AsyncIterator<any>): void => {
      try { void Promise.resolve(target.return?.()).catch(() => {}); }
      catch { /* Preserve the startup error. */ }
    };
    try {
      iterator = open();
      for (const op of operators) {
        const upstream: AsyncIterator<any> = iterator;
        const { result: installed, dependencies } = trackDependencies(() => op.apply(upstream));
        if (dependencies.size > 0) {
          if (installed !== upstream) closeRejected(installed);
          throw new Error("Operators cannot be stateful and depend on other atoms.");
        }
        iterator = installed;
      }
      return iterator;
    } catch (error) {
      if (iterator) closeRejected(iterator);
      throw error;
    } finally {
      setCurrentScope(activationScope);
    }
  };

  try {
    const resultIterable: AsyncIterable<any> = {
      [Symbol.asyncIterator]() {
        return build(() => {
          const iterable = Array.isArray(source) && source.every(isAtomLike)
            ? combineAtoms(source as Readable<any>[])
            : toAsyncIterable(source as PipeInput<any>);
          return iterable[Symbol.asyncIterator]();
        }, ops);
      },
    };

    const result = flow(resultIterable);
    if (ops.some(op => BOUNDED_ITERATION in op)) enableBoundedIteration(result);
    // The landing atom is terminal after completion. Ask the replay operator
    // for a fresh cache reader instead of iterating the completed atom, which
    // now keeps its last value instead of disposing.
    const replayIndex = ops.findLastIndex(op => COMPLETED_REPLAY in op);
    if (replayIndex >= 0) {
      Object.defineProperty(result, REPLAY_ITERATOR, {
        value: () => {
          if (getProducerCompletion(result)?.completed !== true) return undefined;
          let replay = (ops[replayIndex] as any)[COMPLETED_REPLAY]() as AsyncIterator<any> | undefined;
          if (!replay) return undefined;
          replay = build(() => replay!, ops.slice(replayIndex + 1));
          return Object.assign(replay, { [Symbol.asyncIterator]() { return this; } });
        },
      });
    }
    __streamixPipeline(result, [source, ...ops]);
    return result;
  } finally {
    setCurrentScope(creationScope);
  }
}
