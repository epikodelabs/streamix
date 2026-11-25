import type { Readable } from '@epikodelabs/streamix';

/**
 * Marks a Streamix source that crosses an Angular template boundary by
 * reference instead of by value.
 *
 * Angular templates normally read an atom as its current value. Wrapping the
 * atom in `atomRef(...)` keeps the source object itself, so a child component
 * input can subscribe to it independently. This is the default explicit way to
 * pass an atom; ordinary template reads still pass values.
 */
export function atomRef<T extends Readable<any>>(source: T): T {
  return source;
}
