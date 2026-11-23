import { flow, type Readable } from '../atoms/atom';

/**
 * Creates an atom that emits a single value and then completes.
 *
 * This operator is useful for scenarios where you need to treat a static,
 * single value as an atom. It immediately yields the provided `value`
 * and then signals completion, which is a common pattern for creating a
 * "hot" atom from a predefined value.
 *
 * Unlike RxJS `of`, this factory accepts exactly one value; call `from` with
 * an array to emit several values.
 *
 * @template T The type of the value to be emitted.
 * @param value The single value to emit.
 * @returns {Readable<T>} A new atom that emits the value and then completes.
 * @throws {TypeError} When called with more than one argument.
 */
export function of<T = any>(value: T): Readable<T> {
  if (arguments.length > 1) {
    throw new TypeError('of() accepts exactly one value; use from([...]) for multiple values');
  }

  return flow<T>(async function* () {
    yield value;
  });
}
