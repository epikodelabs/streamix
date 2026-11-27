import { flow, type Readable } from '../atoms/atom';
import { toAsyncIterable, type PipeInput } from '../atoms/pipe';
import { forwardAsyncIterable } from '../utils/coordinator';

/**
 * Creates an atom that instantiates its inner stream through a factory.
 *
 * The `factory` function is called when the flow producer is activated by a
 * subscription or scope observation. Subscribers share that producer. Source
 * completion, explicit disposal, or the last unsubscribe releases its resources.
 *
 * @template T The type of the values in the inner stream.
 * @param factory A function that returns the source to be subscribed to.
 * @returns {Readable<T>} A new atom that defers subscription to the inner stream.
 */
export function defer<T = any>(factory: () => PipeInput<T>): Readable<T> {
  return flow<T>(() => forwardAsyncIterable(toAsyncIterable(factory())));
}
