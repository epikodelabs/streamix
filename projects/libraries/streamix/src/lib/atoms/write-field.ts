/**
 * @internal Publishes a source write and returns the assigned value.
 *
 * Used by compiled chained assignments such as `state.count = state.value = 1`
 * where each write must preserve the right-hand value for the next link.
 */
export function ɵwriteValue<T, const V extends NoInfer<T>>(
  source: { set(value: T): void },
  value: V,
): V {
  source.set(value);
  return value;
}

type FieldValue<T, Path extends readonly PropertyKey[]> =
  Path extends readonly [infer Key extends PropertyKey, ...infer Rest extends PropertyKey[]]
    ? Key extends keyof T ? FieldValue<NonNullable<T[Key]>, Rest> : never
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
    if (field && !('value' in field)) {
      throw new TypeError(`Atom field assignments require an own data property: ${String(key)}.`);
    }
    if (!field && key in record) {
      // An inherited member is not part of the snapshot and must not be
      // shadowed by an assignment.
      throw new TypeError(`Atom field assignments require an own data property: ${String(key)}.`);
    }
    const descriptors = Object.getOwnPropertyDescriptors(record) as Record<PropertyKey, PropertyDescriptor>;
    const next = depth + 1 === path.length
      ? value
      : replace(field ? field.value : undefined, depth + 1);
    if (field) {
      field.value = next;
      Object.defineProperty(descriptors, key, { value: field });
    } else {
      // A missing optional property is created on the replacement snapshot.
      descriptors[key] = {
        value: next,
        writable: true,
        enumerable: true,
        configurable: true,
      };
    }
    const replacement = Object.create(prototype, descriptors);
    if (!Object.isExtensible(record)) Object.preventExtensions(replacement);
    return replacement;
  }
  source.set(replace(source.value, 0));
  return value;
}
