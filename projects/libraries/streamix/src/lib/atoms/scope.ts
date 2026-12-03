import { internalRuntime } from '../runtime/runtime';
import { __streamixDebugDispose, __streamixScopeMember } from '../runtime/introspection-hooks';
import { isRuntimeInstrumentationEnabled } from '../runtime/instrumentation';
import { isAtom, isAtomLike } from "../utils/helpers";
import { getProducerCompletion } from "./delivery";
import {
    atom,
    derived,
    getCurrentFormulaContext,
    NO_INITIAL_VALUE,
    PendingAtomError,
    normalizeError,
    onAtomDirtyChange,
    onAtomEmit,
    trackDependencies,
    Writable,
    type DependencySource,
    type Readable
} from "./atom";
import {
    isAtomExpr,
    isDerivedExpr,
    isExprMarker as isExprMarkerBase,
    isFlowExpr,
    isPipeExpr,
    type AtomExpr,
    type DerivedExpr,
    type FlowExpr,
    type PipeExpr,
} from "./expr";
import { getGlobalScope, isScope, type RootScope } from "./root";
import type { Subscription } from "./subscription";
import { ɵcreateDisposer } from "../utils/disposal";

/* ── Internal expression markers for scope() ──────────────────────────────── */

const DYNAMIC_EXPR = Symbol("streamix.dynamicExpr");
const METHOD = Symbol("streamix.method");
/**
 * Dynamic members whose construction-time probe hit a failed dependency.
 * Their error is member state; the eager initialization pass must not treat
 * reading them as a scope() construction failure.
 */
const DEFERRED_MEMBER_ERRORS = new WeakSet<object>();
const RESERVED_SCOPE_KEYS = new Set<PropertyKey>([
  "type", "parent", "cleanups", "snapshot", "dispose",
  "loading", "dirty", "get", "set", "subscribeTo",
  "_pendingCount", "_dirtyCount", "_exports", "_disposed",
  "_rawState", "_ownedAtoms",
]);

/**
 * Built-in atoms every scope owns. A shorthand definition for one of them is
 * dropped with a warning — the scope keeps its own atom — while a setup
 * extension using the name is rejected outright.
 */
const RESERVED_ATOM_KEYS = new Set<PropertyKey>(["loading", "dirty"]);

interface DynamicExpr<T = any, Self = any> {
  [DYNAMIC_EXPR]: true;
  fn: (self: Self, atoms?: any) => Readable<T> | T;
}

type MethodCallback<TSelf = any, TArgs extends any[] = any[], TResult = any> = (self: TSelf, ...args: TArgs) => TResult;
type MethodReturn<T> = T extends (self: any, ...args: infer TArgs) => infer TResult ? (...args: TArgs) => TResult : never;

interface Method<T extends MethodCallback = MethodCallback> {
  [METHOD]: true;
  fn: T;
}

function isDynamicExpr(value: any): value is DynamicExpr {
  return value?. [DYNAMIC_EXPR] === true;
}

function dynamicExpr<T, Self = any>(fn: (self: Self, atoms?: any) => Readable<T> | T): DynamicExpr<T, Self> {
  return { [DYNAMIC_EXPR]: true, fn };
}

function isMethod(value: any): value is Method {
  return value?. [METHOD] === true;
}

/**
 * Marks a scope member as an imperative method instead of a derived value.
 */
export function method<TSelf, TArgs extends any[], TResult>(
  fn: (self: TSelf, ...args: TArgs) => TResult
): Method<(self: TSelf, ...args: TArgs) => TResult> {
  return { [METHOD]: true, fn };
}

function isExprMarkerOrDynamic(value: any): value is AtomExpr | DerivedExpr | PipeExpr | FlowExpr | DynamicExpr {
  return isExprMarkerBase(value) || isDynamicExpr(value);
}

function unwrapDynamicValue<T>(value: T | Readable<T>): T {
  if (!isAtom(value)) return value as T;
  // Raw `.value` fails fast while pending; a pending member stays pending.
  return value.hasValue === false ? NO_INITIAL_VALUE as T : value.value;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value != null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function";
}

type ScopeAtomReader = <T>(atom: Readable<T>) => T;

/**
 * Reads an atom's current value. When called while evaluating a derived scope
 * expression, the atom is also registered as a dependency.
 */
export function get<T>(source: DependencySource<T>): T {
  const formulaContext = getCurrentFormulaContext();
  if (formulaContext) formulaContext.dependencies.add(source);
  return source.value;
}

/**
 * Pushes a value into a writable atom.
 */
export function set<T>(target: Writable<T>, value: T): void {
  if (typeof target?.next !== "function") {
    throw new TypeError("Cannot set a read-only atom.");
  }
  target.next(value);
}

function isRuntimeAtom(value: unknown): value is Readable<any> {
  return isAtom(value) && typeof (value as Readable<any>).dispose === "function";
}

function createTrackedScope(scopeRef: Scope, reader: ScopeAtomReader): any {
  return new Proxy(scopeRef as any, {
    get(target, prop, receiver) {
      const resolved = Reflect.get(target, prop, receiver);
      if (isRuntimeAtom(resolved)) {
        return reader(resolved);
      }

      if (isAtomLike(resolved)) {
        return resolved.value;
      }

      return Reflect.get(target, prop, receiver);
    },
    set(_target, prop, _value, _receiver) {
      throw new TypeError(
        `Cannot assign to "${String(prop)}" inside a derived/formula callback. ` +
        `Formulas must be pure functions of their inputs — use method(...) for imperative writes.`
      );
    },
    apply(_target, _thisArg, argArray) {
      if (argArray.length > 1) {
        return argArray.map((item) => {
          if (isRuntimeAtom(item)) {
            return reader(item);
          }

          if (isAtomLike(item)) {
            return item.value;
          }

          return item;
        });
      }

      const [first] = argArray;
      if (isRuntimeAtom(first)) {
        return reader(first);
      }

      if (isAtomLike(first)) {
        return first.value;
      }

      return first;
    },
  });
}

function evaluateExprMarker(
  marker: AtomExpr | DerivedExpr | PipeExpr | FlowExpr | DynamicExpr,
  scopeRef: Scope,
  atoms?: any,
): Readable<any> {
  if (isAtomExpr(marker)) {
    // An explicit `undefined` initial value is a value, not absence.
    return atom(marker.hasInitialValue ? marker.initialValue : NO_INITIAL_VALUE, marker.options);
  }
  if (isDerivedExpr(marker)) {
    return derived((derivedSelf) => marker.fn(createTrackedScope(scopeRef, derivedSelf.read.bind(derivedSelf)), atoms));
  }
  if (isPipeExpr(marker)) return marker.fn(scopeRef as any, atoms);
  if (isFlowExpr(marker)) return marker.fn(scopeRef as any, atoms);
  if (isDynamicExpr(marker)) {
    const initialDependencies = new Set<DependencySource<any>>();
    const initialScope = createTrackedScope(scopeRef, <T>(atomInstance: Readable<T>) => {
      initialDependencies.add(atomInstance as Readable<any>);
      // Scope construction may seed from a flow that has not emitted yet.
      // The derived node installed below still tracks its first emission.
      return atomInstance.value;
    });
    const evaluateDynamic = (self: any) => marker.fn(self, atoms);
    // Evaluating the callback now lets an atom- or marker-valued formula be
    // returned as itself. A pending input leaves the member pending, and a
    // failed input must become the member's error state rather than abort
    // scope construction; the derived node below replays both cases and
    // subscribes the dependencies that were read before the interruption.
    const probe = trackDependencies(
      () => evaluateDynamic(initialScope),
      { allowUnavailable: true, captureErrors: true },
    );
    const value = probe.result;
    const hasProbeError = "error" in probe;
    const probeError = probe.error;
    for (const dependency of probe.dependencies) {
      initialDependencies.add(dependency);
    }

    if (!hasProbeError) {
      if (isAtomLike(value)) {
        return value;
      }

      if (isExprMarkerBase(value)) {
        return evaluateExprMarker(value, scopeRef, atoms);
      }
    }

    // Only a failed dependency belongs to the member's error channel.
    // Circular formulas, async callbacks, and other programmer errors must
    // still reject the scope() call itself.
    if (hasProbeError) {
      const dependencyFailure = [...initialDependencies].some(
        dependency => (dependency as { error?: unknown }).error === probeError,
      );
      if (!dependencyFailure) throw probeError;
    }

    let seeded = true;
    const member = derived((derivedSelf) => {
      const attachInitialDependencies = () => {
        for (const dependency of initialDependencies) {
          derivedSelf.read(dependency);
        }
      };

      if (seeded) {
        seeded = false;
        if (isThenable(value)) {
          throw new Error("scope() derived callbacks must return synchronously. Use flowExpr()/flow() for async work.");
        }
        attachInitialDependencies();
        if (hasProbeError) throw probeError;
        return unwrapDynamicValue(value as any);
      }

      const inner = evaluateDynamic(createTrackedScope(scopeRef, derivedSelf.read.bind(derivedSelf)));
      if (isThenable(inner)) {
        throw new Error("scope() derived callbacks must return synchronously. Use flowExpr()/flow() for async work.");
      }
      return unwrapDynamicValue(inner as any);
    });
    // The eager member-initialization pass reads every member; a failed
    // dependency has already been recorded on this member's error channel.
    if (hasProbeError) DEFERRED_MEMBER_ERRORS.add(member);
    return member;
  }
  throw new Error("Unknown expression marker");
}

/* ── Type System Definitions ────────────────────────────────────────────────── */

type UnwrapSnapshotValues<T> = {
  [K in keyof T]: T[K] extends Scope<infer U>
    ? UnwrapSnapshotValues<U>
    : T[K] extends { value: infer U }
      ? U
      : T[K] extends Record<string, any>
        ? UnwrapSnapshotValues<T[K]>
        : T[K];
};

export type WidenValue<T> = T;

export type ScopeInstance<T> = T extends Record<string, any>
  ? Simplify<{
      [K in keyof T]:
        T[K] extends Scope<infer U> ? ScopeInstance<U>
        : T[K] extends Readable<infer U> ? U
        : T[K] extends Writable<infer U> ? U
        : T[K];
    }>
  : T;

/**
 * Converts atom-backed scope members into their public value shape.
 */
export type UnwrapScopeValues<T> = {
  [K in keyof T]: T[K] extends Readable<infer U> ? WidenValue<U> : T[K];
};

/**
 * Resolves the atom type associated with a scope field.
 */
export type AtomOf<T> = T extends Writable<infer U> ? Writable<U> : T extends Readable<infer U> ? Readable<U> : never;
/**
 * Extracts the runtime value type from an atom.
 */
export type AtomValueOf<T> = T extends Readable<infer U> ? U : T extends Readable<infer U> ? U : never;

type ScopeAtomOf<T> =
  T extends Scope<infer U> ? ScopeAtoms<U>
  : T extends Writable<infer U> ? Writable<U>
  : T extends Readable<infer U> ? Readable<U>
  : T extends Readable<infer U> ? Readable<U>
  : never;

/**
 * Readable graph available to scope expressions. Scope properties are the atoms;
 * nested scopes retain their own atom graph.
 */
export type ScopeAtoms<T> = { [K in keyof T]: ScopeAtomOf<T[K]> } &
  (<K extends keyof T>(key: K) => ScopeAtomOf<T[K]>);

type DefinedScopeAtoms<Shape extends Record<string, any>> = {
  [K in keyof Shape]: Shape[K] extends Record<string, any>
    ? DefinedScopeAtoms<Shape[K]>
    : Readable<Shape[K]>;
} & (<K extends keyof Shape>(key: K) =>
  Shape[K] extends Record<string, any> ? DefinedScopeAtoms<Shape[K]> : Readable<Shape[K]>);

type DefinedValue<Top extends Record<string, any>, T> =
  | T
  | Method<T extends (...args: any[]) => infer TResult ? (self: any, ...args: Parameters<T>) => TResult : never>
  | AtomExpr<T>
  | DerivedExpr<T, Top>
  | PipeExpr<T, Top>
  | FlowExpr<T, Top>
  | ((self: Top, atoms: DefinedScopeAtoms<Top>) => T | Readable<T>);

type ScopeValue<T> =
  | T extends ScopeReturn<any> ? T
  : T extends Readable<any> ? T
  : T extends Scope<infer U> ? ScopeReturn<ScopeOf<U>>
  : T extends Method<infer TFn> ? MethodReturn<TFn>
  : T extends (...args: any[]) => any ? T
  : T extends readonly any[] ? Writable<T>
  : T extends DerivedExpr<infer U, any> ? Readable<U>
  : T extends PipeExpr<infer U, any> ? Readable<U>
  : T extends FlowExpr<infer U, any> ? Readable<U>
  : T extends AtomExpr<infer U> ? Writable<U>
  : T extends Record<string, any> ? ScopeReturn<ScopeOf<T>>
  : Writable<T>;

type ScopeOf<T extends Record<string, any>> = { [K in keyof T]: ScopeValue<T[K]>; };

type ScopeResolvedFunctionValue<TResult> =
  Awaited<TResult> extends ScopeReturn<any> ? Awaited<TResult>
  : Awaited<TResult> extends Scope<infer U> ? ScopeReturn<ScopeOf<U>>
  : Awaited<TResult> extends Writable<any> ? Awaited<TResult>
  : Awaited<TResult> extends Readable<any> ? Awaited<TResult>
  : Awaited<TResult> extends AtomExpr<infer U> ? Writable<WidenValue<U>>
  : Awaited<TResult> extends DerivedExpr<infer U, any> ? Readable<U>
  : Awaited<TResult> extends PipeExpr<infer U, any> ? Readable<U>
  : Awaited<TResult> extends FlowExpr<infer U, any> ? Readable<U>
  : Readable<WidenValue<Awaited<TResult>>>;

type ScopeResolvedValue<T> =
  T extends ScopeReturn<any> ? T
  : T extends Scope<infer U> ? ScopeReturn<ScopeOf<U>>
  : T extends Method<infer TFn> ? MethodReturn<TFn>
  : T extends Writable<any> ? T
  : T extends Readable<any> ? T
  : T extends AtomExpr<infer U> ? Writable<WidenValue<U>>
  : T extends DerivedExpr<infer U, any> ? Readable<U>
  : T extends PipeExpr<infer U, any> ? Readable<U>
  : T extends FlowExpr<infer U, any> ? Readable<U>
  : T extends (...args: any[]) => infer TResult ? ScopeResolvedFunctionValue<TResult>
  : T extends readonly any[] ? Writable<WidenValue<T>>
  : T extends Record<string, any> ? ScopeReturnFromDefinition<T>
  : Writable<WidenValue<T>>;

/**
 * Applies the internal `ScopeResolvedValue` mapping across a config object.
 */
export type ScopeOfConfig<T extends Record<string, any>> = { [K in keyof T]: ScopeResolvedValue<T[K]>; };
/**
 * Converts an atom-backed member into the value shape exposed on the scope proxy.
 */
export type ScopePublicValue<T> = T extends Readable<infer U> ? WidenValue<U> : T;
/**
 * Return type allowed from the optional `scope(..., setup)` callback.
 */
export type ScopeSetupResult = Record<string | symbol, any> | void;
type ScopeSetupReturn<T> = T extends void ? {} : T;
/**
 * Wrapped scope surface exposed as the first `self` parameter in setup callbacks.
 */
export type ScopeSetupSelf<T extends Record<string, any>> = T & Scope;
/**
 * Wrapped scope surface exposed as the first `self` parameter in config-form setup callbacks.
 */
export type ScopeSetupSelfFromConfig<T extends Record<string, any>> = T & Scope;
type ScopeSetupCallback<TSelf, TScope, TResult extends ScopeSetupResult = ScopeSetupResult> =
  (self: TSelf, scope: TScope) => TResult;

/**
 * Built-in atoms that every scope owns in addition to user-defined state.
 */
export type ScopeReservedAtoms = {
  loading: Readable<boolean>;
  dirty: Readable<boolean>;
};

type IsReadonlyScopeConfigValue<T> =
  T extends DerivedExpr<any, any> ? true
  : T extends PipeExpr<any, any> ? true
  : T extends FlowExpr<any, any> ? true
  : T extends (...args: any[]) => any ? true
  : T extends AtomExpr<any> ? false
  : T extends Writable<any> ? false
  : T extends Readable<any> ? true
  : false;

type ReadonlyScopeConfigKeys<T extends Record<string, any>> = {
  [K in keyof T]-?: IsReadonlyScopeConfigValue<T[K]> extends true ? K : never;
}[keyof T];

type WritableScopeConfigKeys<T extends Record<string, any>> = Exclude<keyof T, ReadonlyScopeConfigKeys<T>>;
type IfEquals<X, Y, A = X, B = never> =
  (<T>() => T extends X ? 1 : 2) extends
  (<T>() => T extends Y ? 1 : 2) ? A : B;
type ReadonlyKeysOf<T extends Record<string, any>> = {
  [K in keyof T]-?: IfEquals<{ [Q in K]: T[K] }, { -readonly [Q in K]: T[K] }, never, K>;
}[keyof T];
type WritableKeysOf<T extends Record<string, any>> = Exclude<keyof T, ReadonlyKeysOf<T>>;
type ScopeRuntimeValueFromPublicValue<T, TReadonly extends boolean> =
  T extends Scope<any> ? T
  : T extends (...args: any[]) => any ? T
  : TReadonly extends true ? Readable<WidenValue<T>> : Writable<WidenValue<T>>;
type ScopeRuntimeFromPublicShape<T extends Record<string, any>> = Simplify<{
  readonly [K in ReadonlyKeysOf<T>]: ScopeRuntimeValueFromPublicValue<T[K], true>;
} & {
  -readonly [K in WritableKeysOf<T>]: ScopeRuntimeValueFromPublicValue<T[K], false>;
}>;

/**
 * Public proxy shape produced from config-form scope definitions.
 */
export type UnwrapScopeValuesFromConfig<T extends Record<string, any>> = Simplify<{
  readonly [K in ReadonlyScopeConfigKeys<T>]: ScopePublicValue<ScopeResolvedValue<T[K]>>;
} & {
  -readonly [K in WritableScopeConfigKeys<T>]: ScopePublicValue<ScopeResolvedValue<T[K]>>;
}>;

/**
 * Maps a scope state shape to the atom graph used by expression helpers.
 */
export type ScopeAtomGraph<T> = T extends Record<string, any>
  ? { [K in keyof T]: T[K] extends Scope<infer U> ? ScopeAtomGraph<U> : AtomOf<ScopeValue<T[K]>> }
  : any;

type ScopeRuntimeShape<T extends Record<string, any>> = Scope<T>;
type ScopeProxy<TRuntime extends Record<string, any>, TValues extends Record<string, any>> =
  ScopeRuntimeShape<TRuntime> &
  TValues &
  ScopeApi<TRuntime>;
type ScopeValueShape<T extends Record<string, any>> = UnwrapScopeValues<T>;
type ScopeConfigValueShape<T extends Record<string, any>> = UnwrapScopeValuesFromConfig<T>;
type NormalizedScope<T extends Record<string, any>> = ScopeProxy<T, ScopeValueShape<T>>;
type ConfiguredScope<T extends Record<string, any>> = ScopeProxy<ScopeRuntimeFromPublicShape<T>, T>;
type ConfiguredScopeDefinition<T extends Record<string, any>> = ScopeProxy<ScopeOfConfig<T>, ScopeConfigValueShape<T>>;
type ScopeReturnFromDefinition<T extends Record<string, any>> = ConfiguredScopeDefinition<T>;
type ScopeWithSetup<TScope, TSetup extends ScopeSetupResult> = TScope & ScopeSetupReturn<TSetup>;
type WritableScopeKey<T extends Record<string, any>> = {
  [K in keyof T]-?: T[K] extends Writable<any> ? K : never;
}[keyof T];
type WritableScopeValue<T extends Record<string, any>, K extends keyof T> =
  T[K] extends Writable<infer TValue> ? TValue : never;

interface ScopeApi<T extends Record<string, any>> {
  /** Returns the atom reference for a named scope member. */
  get<K extends keyof (T & ScopeReservedAtoms)>(
    key: K,
  ): (T & ScopeReservedAtoms)[K];
  /** Pushes a value into a named writable scope atom. */
  set<K extends WritableScopeKey<T>>(
    key: K,
    value: WritableScopeValue<T, K>,
  ): void;
  subscribeTo<K extends keyof (T & ScopeReservedAtoms)>(
    key: K,
    callback: (value: AtomValueOf<(T & ScopeReservedAtoms)[K]>) => void
  ): Subscription;
}

/**
 * Runtime proxy type returned from `scope()` when the state shape is already normalized.
 */
export type ScopeReturn<T extends Record<string, any>> = NormalizedScope<T>;

/**
 * Runtime proxy type returned from `scope()` when using config-form shorthand definitions.
 */
export type ScopeReturnFromConfig<T extends Record<string, any>> = ConfiguredScope<T>;

type ScopeAtomValue<T> = T extends Readable<infer U> ? U : never;

/**
 * Runtime scope instance.
 *
 * A scope owns the atoms created from a definition object, exposes their current
 * values as properties, and provides lifecycle cleanup through {@link dispose}.
 */
export interface Scope<T extends Record<string, any> = Record<string, any>> {
  <A extends Readable<any>>(atom: A): ScopeAtomValue<A>;
  <A extends Readable<any>[]>(...atoms: A): { [K in keyof A]: ScopeAtomValue<A[K]> };
  type: "scope";
  cleanups: Set<() => unknown>;
  parent: Scope | RootScope | null;
  readonly loading: boolean;
  readonly dirty: boolean;
  /**
   * Current member values. Pending members are omitted, so keys may be absent.
   */
  snapshot(): Partial<UnwrapSnapshotValues<T>>;
  dispose(): Promise<void>;
  _pendingCount: number;
  _dirtyCount: number;
  _exports: Set<string | symbol>;
  _disposed: boolean;
  _rawState: Record<string | symbol, any>;
  _ownedAtoms: Set<Readable<any> | Scope>;
}

type Simplify<T> = { [K in keyof T]: T[K] } & {};
type DefinedInput<Top extends Record<string, any>, Shape extends Record<string, any> = Top> = {
  [K in keyof Shape]: Shape[K] extends Scope<any>
    ? Shape[K]
    : Shape[K] extends readonly any[]
      ? DefinedValue<Top, Shape[K]>
      : Shape[K] extends Record<string, any>
        ? DefinedInput<Top, Shape[K]> | DefinedValue<Top, Shape[K]>
        : DefinedValue<Top, Shape[K]>;
};

/**
 * Accepted normalized definition shape for `scope<T>(...)`.
 *
 * Values become writable atoms, function values become derived values, nested
 * objects become nested scopes, and `method(...)` marks imperative actions.
 */
export type ScopeConfig<T extends Record<string, any>> = DefinedInput<T> & ThisType<ScopeReturn<ScopeOf<T>>>;

let currentScope: Scope | null = null;
const atomScopeRegistry = new WeakMap<Readable<any>, Scope>();
const emittedAtomsRegistry = new WeakSet<Readable<any>>();
const settledAtomsRegistry = new WeakSet<Readable<any>>();

/**
 * Returns the scope currently being constructed or evaluated.
 */
export const getCurrentScope = (): Scope | null => currentScope;
/**
 * Replaces the active scope and returns the previous one.
 */
export const setCurrentScope = (scope: Scope | null): Scope | null => {
  const previous = currentScope;
  currentScope = scope;
  return previous;
};

/* ── Context Lifecycle Management ─────────────────────────────────────────── */

function isPlainObject(value: any): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  if (value instanceof Date || value instanceof RegExp || value instanceof Map || value instanceof Set) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isReadonlyScopeStateKey(key: string | symbol, item: any): boolean {
  if (key === "loading" || key === "dirty") return true;
  if (isAtomExpr(item)) return false;
  if (isDynamicExpr(item)) return true;
  if (isDerivedExpr(item) || isPipeExpr(item) || isFlowExpr(item)) return true;
  if (isAtomLike(item)) return typeof (item as any).next !== "function";
  return false;
}

function materializeState(
  scopeRef: Scope,
  input: any,
  visited: WeakMap<object, boolean>,
): Record<string | symbol, any> {
  const rawState: Record<string | symbol, any> = {};
  for (const key of Reflect.ownKeys(input)) {
    const item = input[key];
    if (RESERVED_ATOM_KEYS.has(key)) {
      console.warn(
        `[streamix] scope() ignores state key "${String(key)}": every scope owns a built-in ` +
        `${String(key)} atom, and the definition cannot replace it.`,
      );
      continue;
    }
    if (isExprMarkerOrDynamic(item)) {
      rawState[key] = item;
    } else if (isMethod(item)) {
      rawState[key] = (...args: any[]) => item.fn(scopeRef as any, ...args);
    } else if (isAtomLike(item) || isScope(item)) {
      rawState[key] = item;
    } else if (typeof item === "function") {
      rawState[key] = dynamicExpr(item);
    } else if (isPlainObject(item)) {
      if (visited.has(item)) throw new Error(`Circular reference detected at key: ${String(key)}`);
      visited.set(item, true);
      try {
        rawState[key] = createScopeInternal(() => {
          const childScope = getCurrentScope() as Scope;
          return materializeState(childScope, item, visited);
        });
      } finally {
        visited.delete(item);
      }
    } else {
      rawState[key] = atom(item);
    }
  }

  return rawState;
}

function defineScopeStateProperty(
  scopeRef: Scope,
  key: string | symbol,
  read: (key: string | symbol) => any,
): void {
  const descriptor: PropertyDescriptor = {
    get() {
      const item = read(key);
      if (!isAtomLike(item)) return item;
      // Inside a formula a pending read interrupts evaluation (the shared
      // getter throws UNAVAILABLE_DEPENDENCY); outside it exposes the sentinel.
      if (getCurrentFormulaContext()) return item.value;
      if (item.hasValue === false) {
        // A failed member keeps delivering its error on read; only a truly
        // pending member reports the sentinel.
        if (item.error !== undefined) return item.value;
        return NO_INITIAL_VALUE;
      }
      return item.value;
    },
    enumerable: true,
    configurable: true,
  };

  if (!isReadonlyScopeStateKey(key, scopeRef._rawState[key])) {
    descriptor.set = (value: any) => {
      const activeItem = read(key);
      if (isRuntimeAtom(activeItem)) {
        if (typeof (activeItem as Writable<any>).next !== "function") {
          throw new TypeError(`Cannot assign to read-only scope atom: ${String(key)}`);
        }
        (activeItem as Writable<any>).next(value);
        return;
      }
      throw new TypeError(`Cannot assign to non-atom scope member: ${String(key)}`);
    };
  }

  Object.defineProperty(scopeRef, key, descriptor);
}

function defineScopeExtensionProperties(scopeRef: Scope, extensions: Record<string | symbol, any>): void {
  for (const key of Reflect.ownKeys(extensions)) {
    if (scopeRef._exports.has(key)) {
      throw new Error(`Cannot define scope extension over existing state key: ${String(key)}`);
    }

    if (RESERVED_ATOM_KEYS.has(key)) {
      throw new Error(`Cannot define reserved scope property: ${String(key)}`);
    }

    if (Object.prototype.hasOwnProperty.call(scopeRef, key)) {
      throw new Error(`Cannot define scope extension over existing scope property: ${String(key)}`);
    }

    Object.defineProperty(scopeRef, key, {
      value: extensions[key],
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function createScopeInternal<T extends Record<string, any>>(
  factory: (this: any, self: any) => any,
  setup?: (self: any, scope: any) => ScopeSetupResult,
): ScopeReturn<T> {
  const parent = currentScope ?? getGlobalScope();
  const evaluating = new Set<string | symbol>();

  const scopeCallable = function (first: any, ...rest: any[]) {
    if (rest.length > 0) {
      return [first, ...rest].map((item) => (isAtomLike(item) ? get(item) : item));
    }
    return isAtomLike(first) ? get(first) : first;
  };

  const newScope = Object.assign(scopeCallable, {
    type: "scope",
    cleanups: new Set(),
    parent,
    loading: true,
    dirty: false,
    snapshot() {
      const out: Record<string, any> = {};
      collectScopeValues(newScope as any, out);
      return out as any;
    },
    dispose() {
      return disposeScope(newScope);
    },
    _pendingCount: 0,
    _dirtyCount: 0,
    _exports: new Set(),
    _disposed: false,
    _rawState: {},
    _ownedAtoms: new Set(),
  }) as unknown as Scope;

  internalRuntime.provisionalObject(newScope);
  if (isRuntimeInstrumentationEnabled()) {
    // Read _rawState here, within the scope implementation, rather than from
    // the inspector. Do not access public getters or evaluate expressions.
    internalRuntime.diagnostics.registerScopeState(newScope, () => ({
      disposed: newScope._disposed,
      members: Object.keys(newScope._rawState).map(name => ({ name, value: newScope._rawState[name] })),
    }));
  }
  if (isScope(parent)) {
    const attach = () => { if (!newScope._disposed) parent._ownedAtoms.add(newScope); };
    if (internalRuntime.isProvisional(parent)) attach();
    else internalRuntime.afterCommit(attach);
  }

  const previousScope = currentScope;
  currentScope = newScope;

  try {
    // Safely instantiate loading atom ensuring clean global scope context reversal
    let loadingAtom: Writable<boolean>;
    let dirtyAtom: Writable<boolean>;
    currentScope = null;
    try {
      loadingAtom = atom(true);
      dirtyAtom = atom(false);
    } finally {
      currentScope = newScope;
    }

    newScope._rawState["loading"] = loadingAtom;
    newScope._rawState["dirty"] = dirtyAtom;
    // Factory, setup, or eager formula evaluation can throw below. Register
    // these before any user code runs so disposeScope() releases them too.
    newScope.cleanups.add(() => loadingAtom.dispose());
    newScope.cleanups.add(() => dirtyAtom.dispose());

    const getScopeItem = (key: string | symbol): any => {
      let current = newScope._rawState[key];
      if (isExprMarkerOrDynamic(current)) {
        if (evaluating.has(key)) throw new Error(`Circular dependency loop encountered on: ${String(key)}`);
        evaluating.add(key);
        try {
          current = evaluateExprMarker(current, newScope, atomsAccessor);
          newScope._rawState[key] = current;
          __streamixScopeMember(newScope, key, current);
          defineScopeStateProperty(newScope, key, getScopeItem);
        } finally {
          evaluating.delete(key);
        }
      }
      return current;
    };

    const getAtomItem = (key: string | symbol) => getScopeItem(key);
    const atomsAccessor: any = new Proxy((key: string | symbol) => getAtomItem(key), {
      get(target, prop, receiver) {
        if (prop === "loading" || prop === "dirty" || newScope._exports.has(prop) || Object.prototype.hasOwnProperty.call(newScope._rawState, prop)) {
          return getAtomItem(prop);
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    Object.defineProperties(newScope, {
      get: {
        value: (key: string | symbol) => {
          return getScopeItem(key);
        },
        enumerable: false,
        configurable: true,
        writable: false,
      },
      set: {
        value: (key: string | symbol, value: any) => {
          const item = getScopeItem(key);
          if (!isRuntimeAtom(item) || typeof (item as Writable<any>).next !== "function") {
            throw new TypeError(`Cannot set non-writable scope atom: ${String(key)}`);
          }
          set(item as Writable<any>, value);
        },
        enumerable: false,
        configurable: true,
        writable: false,
      },
      subscribeTo: {
        value: (key: string | symbol, callback: Function) => {
          const node = getScopeItem(key);
          if (!node?.subscribe) {
            throw new Error(`Cannot subscribe to non-atom structure at key: ${String(key)}`);
          }
          return node.subscribe(callback);
        },
        enumerable: false,
        configurable: true,
        writable: false,
      },
    });

    defineScopeStateProperty(newScope, "loading", getScopeItem);
    defineScopeStateProperty(newScope, "dirty", getScopeItem);

    const output = factory.call(newScope, newScope);
    const dataState = output?.rawState ?? output;

    if (dataState && typeof dataState === "object") {
      for (const key of Reflect.ownKeys(dataState)) {
        if (RESERVED_SCOPE_KEYS.has(key)) {
          throw new Error(`scope() cannot define reserved property: ${String(key)}`);
        }

        newScope._rawState[key] = dataState[key];
        newScope._exports.add(key);
        defineScopeStateProperty(newScope, key, getScopeItem);
      }
    }

    for (const key of Reflect.ownKeys(newScope._rawState)) {
      if (!isExprMarkerOrDynamic(newScope._rawState[key])) continue;
      try {
        // `get` installs the evaluated atom. Reading `.value` forces lazy
        // derived initialization; the public property getter short-circuits
        // pending members and would hide async/circular formula errors.
        const item = (newScope as any).get(key);
        if (isAtomLike(item)) {
          try {
            void item.value;
          } catch (error) {
            if (!(error instanceof PendingAtomError)) throw error;
          }
        }
      } catch (error) {
        // A member whose dependency failed records that failure on its own
        // error channel; construction continues. Anything else (circular
        // formulas, async callbacks) still rejects the scope() call.
        const member = newScope._rawState[key];
        if (!DEFERRED_MEMBER_ERRORS.has(member as object)) throw error;
      }
    }

    for (const item of Object.values(newScope._rawState)) {
      if (isScope(item as Scope | RootScope | null)) {
        (item as Scope).parent = newScope as any;
      }
    }

    trackReferencedWritableLoading(newScope);

    const extensions = setup?.(newScope as any, newScope as any);
    if (extensions != null) {
      if (typeof extensions !== "object") {
        throw new TypeError("scope() setup callback must return an object or void.");
      }
      defineScopeExtensionProperties(newScope, extensions);
    }

    if (newScope._pendingCount === 0 && loadingAtom.value !== false) {
      loadingAtom.next(false);
    }

    return newScope as any;
  } catch (err) {
    disposeScope(newScope);
    throw normalizeError(err);
  } finally {
    currentScope = previousScope;
  }
}

/**
 * Creates a scope from a config factory and optional setup extension.
 */
export function scope<TConfig extends Record<string, any>, TSetup extends ScopeSetupResult>(
  definition: (this: Simplify<ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>>) => TConfig,
  setup: (
    self: ScopeSetupSelfFromConfig<Simplify<UnwrapScopeValuesFromConfig<TConfig>>>,
    scope: ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>
  ) => TSetup
): ScopeWithSetup<ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>, TSetup>;

/**
 * Creates a scope from a plain object definition and optional setup extension.
 */
export function scope<TConfig extends Record<string, any>, TSetup extends ScopeSetupResult>(
  definition: TConfig,
  setup: (
    self: ScopeSetupSelfFromConfig<Simplify<UnwrapScopeValuesFromConfig<TConfig>>>,
    scope: ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>
  ) => TSetup
): ScopeWithSetup<ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>, TSetup>;

/**
 * Creates a scope from a config factory.
 */
export function scope<TConfig extends Record<string, any>>(
  definition: (this: Simplify<ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>>) => TConfig
): ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>;

/**
 * Creates a scope from a plain object definition.
 */
export function scope<TConfig extends Record<string, any>>(
  definition: TConfig
): ScopeReturnFromConfig<UnwrapScopeValuesFromConfig<TConfig>>;

/**
 * Creates a scope with an explicit normalized state shape and setup extension.
 */
export function scope<T extends Record<string, any>, TSetup extends ScopeSetupResult>(
  definition: (this: ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>) => ScopeConfig<T>,
  setup: ScopeSetupCallback<
    ScopeSetupSelf<Simplify<UnwrapScopeValues<ScopeOf<T>>>>,
    ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>,
    TSetup
  >
): ScopeWithSetup<ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>, TSetup>;

/**
 * Creates a scope with an explicit normalized state shape.
 */
export function scope<T extends Record<string, any>>(
  definition: (this: ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>) => ScopeConfig<T>
): ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>;

/**
 * Creates a scope with an explicit normalized state shape from an object definition and setup extension.
 */
export function scope<T extends Record<string, any>, TSetup extends ScopeSetupResult>(
  definition: ScopeConfig<T>,
  setup: ScopeSetupCallback<
    ScopeSetupSelf<Simplify<UnwrapScopeValues<ScopeOf<T>>>>,
    ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>,
    TSetup
  >
): ScopeWithSetup<ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>, TSetup>;

/**
 * Creates a scope with an explicit normalized state shape from an object definition.
 */
export function scope<T extends Record<string, any>>(
  definition: ScopeConfig<T>
): ScopeReturnFromConfig<Simplify<UnwrapScopeValues<ScopeOf<T>>>>;

/**
 * Creates a scope from either a config object or config factory.
 */
export function scope(
  definition: any,
  setup?: (self: any, scope: any) => ScopeSetupResult,
): any {
  const isFactory = typeof definition === "function";

  return createScopeInternal(
    function (this: any) {
      const source = isFactory ? definition.call(this) : definition;
      if (source && typeof source.then === "function") {
        throw new TypeError(
          "scope() factories must return state synchronously. " +
          "Use flow() or flowExpr() for asynchronous work.",
        );
      }
      const current = getCurrentScope() as Scope;
      return materializeState(current, source, new WeakMap());
    },
    setup
  );
}

/* ── Scope Disposal ───────────────────────────────────────────────────────── */

function updateScopeHierarchy(
  startNode: Scope | RootScope | null,
  dynamicDelta: { pending?: number; dirty?: number },
): void {
  const pendingDelta = dynamicDelta.pending ?? 0;
  const dirtyDelta = dynamicDelta.dirty ?? 0;
  if (pendingDelta === 0 && dirtyDelta === 0) return;

  let current: Scope | RootScope | null = startNode;

  while (isScope(current) && !current._disposed) {
    if (pendingDelta !== 0) {
      current._pendingCount = Math.max(0, current._pendingCount + pendingDelta);
      const loadingAtom = current._rawState["loading"] as Writable<boolean> | undefined;

      if (loadingAtom) {
        const isCurrentlyLoading = current._pendingCount > 0;
        if (loadingAtom.value !== isCurrentlyLoading) {
          loadingAtom.next(isCurrentlyLoading);
        }
      }
    }

    if (dirtyDelta !== 0) {
      current._dirtyCount = Math.max(0, current._dirtyCount + dirtyDelta);
      const dirtyAtom = current._rawState["dirty"] as Writable<boolean> | undefined;

      if (dirtyAtom) {
        const isCurrentlyDirty = current._dirtyCount > 0;
        if (dirtyAtom.value !== isCurrentlyDirty) {
          dirtyAtom.next(isCurrentlyDirty);
        }
      }
    }

    current = current.parent;
  }
}

function updatePendingHierarchy(startNode: Scope | RootScope | null, dynamicDelta: number): void {
  updateScopeHierarchy(startNode, { pending: dynamicDelta });
}

function updateDirtyHierarchy(startNode: Scope | RootScope | null, dynamicDelta: number): void {
  updateScopeHierarchy(startNode, { dirty: dynamicDelta });
}

const scopeDisposals = new WeakMap<Scope, () => Promise<void>>();

/** Disposes a scope and awaits its owned resources and cleanup hooks. */
export function disposeScope(sc: Scope): Promise<void> {
  let dispose = scopeDisposals.get(sc);
  if (!dispose) {
    dispose = ɵcreateDisposer(queue => {
      sc._disposed = true;
      __streamixDebugDispose(sc);

      for (const hook of sc.cleanups) {
        queue.run(() => {
          try { return hook(); }
          catch (error) {
            console.error("[streamix] scope cleanup hook threw during disposal:", error);
            throw error;
          }
        });
      }
      sc.cleanups.clear();

      updateScopeHierarchy(sc.parent, { pending: -sc._pendingCount, dirty: -sc._dirtyCount });
      sc._pendingCount = 0;
      sc._dirtyCount = 0;
      if (isScope(sc.parent)) sc.parent._ownedAtoms.delete(sc);

      for (const activeItem of sc._ownedAtoms) queue.run(() => activeItem.dispose());
      sc._ownedAtoms.clear();
    });
    scopeDisposals.set(sc, dispose);
  }
  return dispose();
}

/* ── Registry Linkage Handlers ───────────────────────────────────────────── */

/**
 * Attaches a newly created atom to the current scope for lifecycle and state tracking.
 */
export function registerWithCurrentScope(atomInstance: Readable<any>): void {
  if (!currentScope) return;

  const targetContext = currentScope;
  if (internalRuntime.isProvisional(atomInstance) && !internalRuntime.isProvisional(targetContext)) {
    internalRuntime.afterCommit(() => attachToScope(atomInstance, targetContext));
    return;
  }
  attachToScope(atomInstance, targetContext);
}

function attachToScope(atomInstance: Readable<any>, targetContext: Scope): void {
  if (targetContext._disposed || atomInstance.disposed) return;
  targetContext._ownedAtoms.add(atomInstance);
  atomScopeRegistry.set(atomInstance, targetContext);

  updateScopeHierarchy(targetContext, { pending: 1, dirty: atomInstance.dirty ? 1 : 0 });
  if (targetContext._disposed || atomInstance.disposed) return;

  let trackingStopped = false;
  const trackingCleanups: Array<() => void> = [];
  const stopTracking = () => {
    if (trackingStopped) return;
    trackingStopped = true;
    targetContext.cleanups.delete(stopTracking);
    for (const stop of trackingCleanups.splice(0)) stop();
  };
  const addTrackingCleanup = (stop: () => void) => {
    if (trackingStopped) stop();
    else trackingCleanups.push(stop);
  };
  targetContext.cleanups.add(stopTracking);

  const disposers = (atomInstance as any)._onDispose;
  if (disposers instanceof Set) {
    const earlyDetachmentHook = () => {
      stopTracking();
      targetContext._ownedAtoms.delete(atomInstance);
      const pending = settledAtomsRegistry.has(atomInstance) ? 0 : -1;
      settledAtomsRegistry.add(atomInstance);
      if (!targetContext._disposed) {
        updateScopeHierarchy(targetContext, {
          pending,
          dirty: atomInstance.dirty ? -1 : 0,
        });
      }
    };
    disposers.add(earlyDetachmentHook);
    addTrackingCleanup(() => disposers.delete(earlyDetachmentHook));
  }

  const stopEmitTracking = onAtomEmit(atomInstance, () => markAtomAsEmitted(atomInstance));
  addTrackingCleanup(stopEmitTracking);

  const completion = getProducerCompletion(atomInstance);
  if (completion) {
    const stopCompletionTracking = completion.onComplete(() => settleAtomLoading(atomInstance));
    addTrackingCleanup(stopCompletionTracking);
  }

  const stopDirtyTracking = onAtomDirtyChange(atomInstance, (dirty) => {
    if (targetContext._disposed) return;
    updateDirtyHierarchy(targetContext, dirty ? 1 : -1);
  });
  addTrackingCleanup(stopDirtyTracking);
}

/**
 * Marks an atom as having produced its first value for scope loading bookkeeping.
 */
export function markAtomAsEmitted(atomInstance: Readable<any>): void {
  if (emittedAtomsRegistry.has(atomInstance)) return;
  emittedAtomsRegistry.add(atomInstance);
  settleAtomLoading(atomInstance);
}

/** Settles initial loading without inventing a value for an empty source. */
function settleAtomLoading(atomInstance: Readable<any>): void {
  if (settledAtomsRegistry.has(atomInstance)) return;
  settledAtomsRegistry.add(atomInstance);
  const contextRef = atomScopeRegistry.get(atomInstance);
  if (contextRef && !contextRef._disposed) updatePendingHierarchy(contextRef, -1);
}

/**
 * Returns whether an atom has emitted at least once.
 */
export function hasAtomEmitted(atomInstance: Readable<any>): boolean {
  return emittedAtomsRegistry.has(atomInstance);
}

function trackReferencedWritableLoading(scopeRef: Scope): void {
  const tracked = new Set<Readable<any>>();

  for (const item of Object.values(scopeRef._rawState)) {
    if (!isAtom(item) || typeof (item as Writable<any>).next !== "function") continue;
    if (atomScopeRegistry.get(item) === scopeRef) continue;
    if (tracked.has(item) || hasAtomEmitted(item)) continue;

    tracked.add(item);
    updatePendingHierarchy(scopeRef, 1);

    let settled = false;
    let stopEmitTracking: () => void;
    const disposeHandlers = (item as any)._onDispose;

    const settle = () => {
      if (settled) return;
      settled = true;

      stopEmitTracking();
      if (disposeHandlers instanceof Set) {
        disposeHandlers.delete(settle);
      }

      if (!scopeRef._disposed) {
        updatePendingHierarchy(scopeRef, -1);
      }
    };

    stopEmitTracking = onAtomEmit(item, settle);

    if (disposeHandlers instanceof Set) {
      disposeHandlers.add(settle);
      scopeRef.cleanups.add(() => disposeHandlers.delete(settle));
    }
    scopeRef.cleanups.add(() => stopEmitTracking());
  }
}

/* ── Snapshot Generation ─────────────────────────────────────────────────── */

function collectScopeValues(sc: Scope, result: Record<string, any>): void {
  for (const key of sc._exports) {
    const instance = sc._rawState[key];
    if (instance && (typeof instance === "object" || typeof instance === "function")) {
      if (instance.type === "atom") {
        // Pending members are omitted, matching the React and Vue SSR
        // snapshots, instead of leaking the internal sentinel.
        if (!hasAtomEmitted(instance)) continue;
        try {
          result[key as string] = instance.value;
        } catch {
          const safe = instance.safeValue;
          if (safe === NO_INITIAL_VALUE) continue;
          result[key as string] = safe;
        }
      } else if (instance.type === "scope") {
        result[key as string] = (instance as Scope).snapshot();
      } else {
        result[key as string] = instance;
      }
    } else {
      result[key as string] = instance;
    }
  }
}
