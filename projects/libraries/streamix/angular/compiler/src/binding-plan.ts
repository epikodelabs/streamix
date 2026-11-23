export type SxBindingKind =
  | 'text'
  | 'text-node'
  | 'text-expression'
  | 'text-expression-node'
  | 'property'
  | 'property-expression'
  | 'attribute'
  | 'attribute-expression'
  | 'class'
  | 'class-expression'
  | 'class-map'
  | 'style'
  | 'style-expression'
  | 'style-map'
  | 'event';

/** Offsets of an sx attribute or compiler-recognized Angular binding. */
export interface SxSourceSpan {
  readonly start: number;
  readonly end: number;
}

export interface SxBindingPlanEntry {
  readonly slot: number;
  readonly kind: SxBindingKind;
  readonly node: string;
  /**
   * Direct DependencySource path for normal bindings, or the original
   * interpolation expression for expression/invalidation entries.
   */
  readonly source: string;
  readonly name?: string;
  /** Position among rendered element and text children, excluding hydration comments. */
  readonly textChildIndex?: number;
  /** DependencySource paths referenced by an expression/invalidation entry. */
  readonly dependencies?: readonly string[];
  /** Angular event modifiers (`stop`, `prevent`, `enter`, …) for event entries. */
  readonly modifiers?: readonly string[];
  /**
   * Prepared listener body for event entries the parser already rewrote
   * (two-way write-back). Used verbatim; otherwise the entry's `source` call
   * is prefixed with the component context.
   */
  readonly handler?: string;
  /** Present when the entry was extracted from a parsed template. */
  readonly span?: SxSourceSpan;
}

/**
 * Compiler-neutral binding plan.
 *
 * Angular template parsing can feed this representation before the final
 * TypeScript code-emission step.
 */
export interface SxBindingPlan {
  readonly size: number;
  readonly bindings: readonly SxBindingPlanEntry[];
}

export function createBindingPlan(
  bindings: readonly Omit<SxBindingPlanEntry, 'slot'>[],
): SxBindingPlan {
  return {
    size: bindings.length,
    bindings: bindings.map((binding, slot) => ({
      ...binding,
      slot,
    })),
  };
}
