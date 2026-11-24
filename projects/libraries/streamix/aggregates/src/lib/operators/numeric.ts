/**
 * Runtime guard for numeric aggregates. TypeScript's number annotation does
 * not constrain values that arrive from untyped sources or selectors, so the
 * aggregate operators reject non-numbers instead of coercing or concatenating
 * them.
 * @internal
 */
export function assertNumeric(
  value: unknown,
  operator: string,
  index: number,
): number {
  if (typeof value !== 'number') {
    let received: string = typeof value;
    if (value === null) received = 'null';
    else if (Array.isArray(value)) received = 'array';
    throw new TypeError(
      `${operator}() expected a number at index ${index}, received ${received}`,
    );
  }

  return value;
}
