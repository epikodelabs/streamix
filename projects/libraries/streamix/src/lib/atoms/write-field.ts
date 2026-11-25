type FieldValue<T, Path extends readonly PropertyKey[]> =
  Path extends readonly [infer Key extends PropertyKey, ...infer Rest extends PropertyKey[]]
    ? Key extends keyof T ? FieldValue<T[Key], Rest> : never
    : T;

/** @internal Publishes an immutable field assignment and returns the assigned value. */
export function ɵwriteAtomField<T, const Path extends readonly [PropertyKey, ...PropertyKey[]], const V>(
  source: { readonly value: T; set(value: T): void }, path: Path, value: V & NoInfer<FieldValue<T, Path>>,
): V {
  function replace<R>(record: R, depth: number): R {
    if (record === null || typeof record !== 'object') {
      throw new TypeError('Atom field assignments require plain objects.');
    }
    const prototype = Object.getPrototypeOf(record);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Atom field assignments require plain objects.');
    }
    const key = path[depth];
    const field = Object.getOwnPropertyDescriptor(record, key);
    if (!field || !('value' in field)) {
      throw new TypeError(`Atom field assignments require an own data property: ${String(key)}.`);
    }
    const descriptors = Object.getOwnPropertyDescriptors(record);
    field.value = depth + 1 === path.length ? value : replace(field.value, depth + 1);
    Object.defineProperty(descriptors, key, { value: field });
    const replacement = Object.create(prototype, descriptors);
    if (!Object.isExtensible(record)) Object.preventExtensions(replacement);
    return replacement;
  }
  source.set(replace(source.value, 0));
  return value;
}
