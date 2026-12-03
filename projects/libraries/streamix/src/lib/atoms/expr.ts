import { NO_INITIAL_VALUE, type Readable, type AtomOptions } from "./atom";
import { ScopeAtomGraph } from "./scope";

export const ATOM_EXPR = Symbol("streamix.atomExpr");
export const DERIVED_EXPR = Symbol("streamix.derivedExpr");
export const PIPE_EXPR = Symbol("streamix.pipeExpr");
export const FLOW_EXPR = Symbol("streamix.flowExpr");

/**
 * Scope-definition marker for a writable atom.
 *
 * Use inside `scope({...})` when a field should stay writable but needs atom
 * options or an explicitly optional initial value.
 */
export interface AtomExpr<T = any> {
  [ATOM_EXPR]: true;
  /** Distinguishes an explicit `undefined` initial value from no initial value. */
  hasInitialValue: boolean;
  initialValue?: T;
  options?: AtomOptions;
}

/**
 * Scope-definition marker for a readonly derived value.
 */
export interface DerivedExpr<T = any, Self = any> {
  [DERIVED_EXPR]: true;
  fn: (self: Self, atoms: ScopeAtomGraph<Self>) => T;
}

/**
 * Scope-definition marker for an atom produced from the current scope state and
 * reactive ref graph.
 */
export interface PipeExpr<T = any, Self = any> {
  [PIPE_EXPR]: true;
  fn: (self: Self, atoms: ScopeAtomGraph<Self>) => Readable<T>;
}

/**
 * Scope-definition marker for a flow-backed atom produced from the current
 * scope state and reactive ref graph.
 */
export interface FlowExpr<T = any, Self = any> {
  [FLOW_EXPR]: true;
  fn: (self: Self, atoms: ScopeAtomGraph<Self>) => Readable<T>;
}

export function isAtomExpr(value: any): value is AtomExpr {
  return value != null && typeof value === "object" && value[ATOM_EXPR] === true;
}

export function isDerivedExpr(value: any): value is DerivedExpr {
  return value != null && typeof value === "object" && value[DERIVED_EXPR] === true;
}

export function isPipeExpr(value: any): value is PipeExpr {
  return value != null && typeof value === "object" && value[PIPE_EXPR] === true;
}

export function isFlowExpr(value: any): value is FlowExpr {
  return value != null && typeof value === "object" && value[FLOW_EXPR] === true;
}

/**
 * Marks a scope field as a writable atom expression.
 *
 * ```ts
 * const s = scope({
 *   count: atomExpr(0),
 * });
 * ```
 */
export function atomExpr<T>(initialValue?: T, options?: AtomOptions): AtomExpr<T> {
  return {
    [ATOM_EXPR]: true,
    hasInitialValue: arguments.length > 0 && initialValue !== NO_INITIAL_VALUE,
    initialValue,
    options,
  };
}

/**
 * Marks a scope field as a readonly derived expression.
 *
 * Plain functions in config-form scopes are also treated as derived values, but
 * this marker is useful when a more explicit definition is desired.
 */
export function derivedExpr<TReturn, Self = any>(
  fn: (self: Self, atoms: ScopeAtomGraph<Self>) => TReturn,
): DerivedExpr<TReturn, Self> {
  return { [DERIVED_EXPR]: true, fn };
}

/**
 * Marks a scope field as an atom produced by a pipe-style expression.
 */
export function pipeExpr<T, Self = any>(fn: (self: Self, atoms: ScopeAtomGraph<Self>) => Readable<T>): PipeExpr<T, Self> {
  return { [PIPE_EXPR]: true, fn };
}

/**
 * Marks a scope field as an atom produced by a flow-style expression.
 */
export function flowExpr<T, Self = any>(fn: (self: Self, atoms: ScopeAtomGraph<Self>) => Readable<T>): FlowExpr<T, Self> {
  return { [FLOW_EXPR]: true, fn };
}

export function isExprMarker(value: any): value is AtomExpr | DerivedExpr | PipeExpr | FlowExpr {
  return isAtomExpr(value) || isDerivedExpr(value) || isPipeExpr(value) || isFlowExpr(value);
}
