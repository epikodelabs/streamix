import { derived, type AtomOptions, type DerivedScope, type Readable, type SyncOnly } from './atom';

/**
 * Internal spike (issue #290). Not exported from the public API.
 *
 * Whole-value recomputation remains the correctness reference. A caller may
 * provide an explicit patch strategy; the helper only uses it when the new
 * input can be described relative to the previous one. Every other case falls
 * back to `compute`, so an operator is never incrementalized implicitly.
 */
export const RECOMPUTE = Symbol('streamix.incremental.recompute');

/** Explicit incremental strategy for one derived workload. */
export interface IncrementalStrategy<Input, Value> {
  /** Whole-value baseline. Also the fallback whenever `update` declines. */
  compute(input: Input): Value;
  /**
   * Returns the next value when the input change can be described safely, or
   * {@link RECOMPUTE} to use the whole-value baseline instead.
   */
  update?(previous: Value, previousInput: Input, nextInput: Input): Value | typeof RECOMPUTE;
}

/**
 * Creates a derived value with an optional, caller-declared update strategy.
 *
 * The first evaluation and every unrepresentable change recompute the whole
 * value. This keeps equivalence with the baseline while allowing expensive
 * workloads (large sorted lists, aggregates, trees) to reuse prior work.
 */
export function incrementalDerived<Input, Value>(
  read: (self: DerivedScope) => Input,
  strategy: IncrementalStrategy<Input, Value>,
  options?: AtomOptions,
): Readable<Value> {
  let initialized = false;
  let previousInput!: Input;
  let previousValue!: Value;

  return derived<Value>((self) => {
    const input = read(self);

    if (initialized && strategy.update) {
      const patched = strategy.update(previousValue, previousInput, input);
      if (patched !== RECOMPUTE) {
        previousInput = input;
        previousValue = patched;
        return patched as SyncOnly<Value>;
      }
    }

    const value = strategy.compute(input);
    initialized = true;
    previousInput = input;
    previousValue = value;
    return value as SyncOnly<Value>;
  }, options);
}
