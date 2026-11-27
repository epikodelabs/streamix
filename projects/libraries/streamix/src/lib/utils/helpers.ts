import type { DependencySource, Readable, Writable } from "../atoms/atom";

export const NO_INITIAL_VALUE = Symbol("streamix.noInitialValue");

/* ── Shared type guards ─────────────────────────────────────────────────── */

/**
 * Internal type guards shared across the library.
 *
 * Keeping them in one place prevents ng-packagr from emitting duplicate
 * helpers with numbered suffixes in the FESM bundle.
 */

export function isAtomLike(value: unknown): value is Readable<any> {
  return value != null && (value as any).type === "atom";
}

export function isAtom(value: unknown): value is Readable<any> {
  return value !== null && typeof value === "object" && (value as any).type === "atom";
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<any> {
  return value != null && typeof (value as any)[Symbol.asyncIterator] === "function";
}

export function isIterable(value: unknown): value is Iterable<any> {
  return value != null && typeof (value as any)[Symbol.iterator] === "function";
}

/* ── Shared framework source-state helpers (@internal) ───────────────────── */

/**
 * Framework delivery contract, shared across Angular, React, and Vue adapters:
 * failed reads propagate their error, pending reads remain undefined, and
 * completed sources retain their final cached emission.
 *
 * @internal
 */
export type ɵSourceState =
  | { status: "value"; value: unknown }
  | { status: "pending" }
  | { status: "completed" }
  | { status: "failed"; error: unknown };

/** @internal */
export function ɵviewValue<T>(value: T): T {
  return value === NO_INITIAL_VALUE ? undefined as T : value;
}

/** @internal */
export function ɵcompletedSourceValue<T = unknown>(source: DependencySource<T>): { found: boolean; value?: T } {
  if (!("safeValue" in source)) return { found: false };
  if ((source as { readonly hasValue?: unknown }).hasValue === false) return { found: false };
  try {
    return { found: true, value: ɵviewValue((source as { readonly safeValue: T }).safeValue) };
  } catch {
    return { found: false };
  }
}

/** @internal */
export function ɵreadSourceState(source: DependencySource<unknown>): ɵSourceState {
  const disposed = (source as { disposed?: unknown }).disposed === true;
  const storedError = (source as { error?: unknown }).error;
  if (disposed && storedError !== undefined) return { status: "failed", error: storedError };
  if (disposed) return { status: "completed" };
  try {
    const value = source.value;
    return value === NO_INITIAL_VALUE ? { status: "pending" } : { status: "value", value };
  } catch (error) {
    const currentError = (source as { error?: unknown }).error;
    if (currentError !== undefined) return { status: "failed", error: currentError };
    if ((source as { hasValue?: unknown }).hasValue === false) return { status: "pending" };
    return { status: "failed", error: storedError !== undefined ? storedError : error };
  }
}

/* ── Shared SSR snapshot helpers (@internal) ─────────────────────────────── */

/** @internal */
export type ɵAtomSnapshot = Record<string, unknown>;

/** @internal */
export interface ɵAtomSnapshotPayload {
  readonly version: 1 | 2;
  readonly atoms: ɵAtomSnapshot;
}

/** @internal */
export function ɵcreateAtomSnapshot(sources: Record<string, DependencySource<unknown>>): ɵAtomSnapshot {
  const snapshot: ɵAtomSnapshot = {};
  for (const [name, source] of Object.entries(sources)) {
    const state = ɵreadSourceState(source);
    let value: unknown;
    if (state.status === "value") {
      value = state.value;
    } else if (state.status === "completed") {
      const completed = ɵcompletedSourceValue(source);
      if (!completed.found) continue;
      value = completed.value;
    } else {
      continue;
    }
    // Own data property prevents `__proto__` keys from invoking prototype setters.
    Object.defineProperty(snapshot, name, { value, enumerable: true, configurable: true, writable: true });
  }
  return snapshot;
}

/** @internal */
export function ɵhydrateAtomSnapshot(
  targets: Record<string, Writable<unknown>>,
  snapshot: ɵAtomSnapshot,
): void {
  const entries = Object.entries(snapshot);
  for (const [name] of entries) {
    if (!Object.prototype.hasOwnProperty.call(targets, name)) {
      throw new Error(`Unknown atom snapshot key: ${name}`);
    }
  }
  for (const [name, value] of entries) targets[name].next(value);
}

function assertSnapshotValue(value: unknown, path: string, ancestors: Set<object>, prefix: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (Object.is(value, -0)) throw new Error(`${prefix} is not serializable: ${path} is negative zero`);
    if (!Number.isFinite(value)) throw new Error(`${prefix} is not serializable: ${path} is ${String(value)}`);
    return;
  }
  if (value === undefined) throw new Error(`${prefix} is not serializable: ${path} contains undefined; only a top-level atom value may be undefined`);
  if (typeof value === "bigint") throw new Error(`${prefix} is not serializable: ${path} is a bigint`);
  if (typeof value === "symbol" || typeof value === "function") throw new Error(`${prefix} is not serializable: ${path} is a ${typeof value}`);
  if (ancestors.has(value)) throw new Error(`${prefix} is not serializable: ${path} contains a circular reference`);
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${prefix} is not serializable: ${path} is not a plain object or array`);
  }
  if (Object.getOwnPropertySymbols(value).some(key => Object.prototype.propertyIsEnumerable.call(value, key))) {
    throw new Error(`Atom snapshot is not serializable: ${path} contains an enumerable symbol key`);
  }
  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) assertSnapshotValue(value[index], `${path}[${index}]`, ancestors, prefix);
  } else {
    for (const [key, item] of Object.entries(value)) assertSnapshotValue(item, `${path}.${key}`, ancestors, prefix);
  }
  ancestors.delete(value);
}

/** @internal */
export function ɵserializeAtomSnapshot(
  sources: Record<string, DependencySource<unknown>>,
  prefix = "Atom snapshot",
): string {
  const encoded: Record<string, { readonly t: "json"; readonly v: unknown } | { readonly t: "undefined" }> = {};
  for (const [name, value] of Object.entries(ɵcreateAtomSnapshot(sources))) {
    let entry: { readonly t: "json"; readonly v: unknown } | { readonly t: "undefined" };
    if (value === undefined) entry = { t: "undefined" };
    else {
      assertSnapshotValue(value, name, new Set(), prefix);
      entry = { t: "json", v: value };
    }
    Object.defineProperty(encoded, name, { value: entry, enumerable: true, configurable: true, writable: true });
  }
  let json: string | undefined;
  try {
    json = JSON.stringify({ version: 2 as const, atoms: encoded });
  } catch (error) {
    throw new Error(`${prefix} is not serializable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json === undefined) throw new Error(`${prefix} is not serializable`);
  return json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/** @internal */
export function ɵparseAtomSnapshot(serialized: string): ɵAtomSnapshotPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    throw new Error("Invalid Streamix atom snapshot JSON");
  }
  const version = typeof parsed === "object" && parsed !== null ? (parsed as { version?: unknown }).version : undefined;
  const rawAtoms = typeof parsed === "object" && parsed !== null ? (parsed as { atoms?: unknown }).atoms : undefined;
  if (
    (version !== 1 && version !== 2) ||
    typeof rawAtoms !== "object" || rawAtoms === null || Array.isArray(rawAtoms)
  ) {
    throw new Error("Invalid Streamix atom snapshot payload");
  }
  if (version === 1) return { version: 1, atoms: rawAtoms as ɵAtomSnapshot };
  const atoms: ɵAtomSnapshot = {};
  for (const [name, encoded] of Object.entries(rawAtoms)) {
    if (typeof encoded !== "object" || encoded === null || Array.isArray(encoded)) {
      throw new Error("Invalid Streamix atom snapshot payload");
    }
    const tag = (encoded as { t?: unknown }).t;
    if (tag === "undefined") {
      Object.defineProperty(atoms, name, { value: undefined, enumerable: true, configurable: true, writable: true });
    } else if (tag === "json" && Object.prototype.hasOwnProperty.call(encoded, "v")) {
      Object.defineProperty(atoms, name, { value: (encoded as { v: unknown }).v, enumerable: true, configurable: true, writable: true });
    } else {
      throw new Error("Invalid Streamix atom snapshot payload");
    }
  }
  return { version: 2, atoms };
}

/** @internal */
export function ɵhydrateAtomPayload(
  targets: Record<string, Writable<unknown>>,
  payload: ɵAtomSnapshotPayload,
  prefix = "Atom snapshot",
): void {
  const unknown = Object.keys(payload.atoms)
    .filter(name => !Object.prototype.hasOwnProperty.call(targets, name))
    .sort();
  if (unknown.length > 0) {
    throw new Error(
      `${prefix} keys do not match hydration targets (expected: ${Object.keys(targets).sort().join(", ")}; received: ${Object.keys(payload.atoms).sort().join(", ")})`,
    );
  }
  ɵhydrateAtomSnapshot(targets, payload.atoms);
}

/** @internal */
export function ɵrenderAtomSnapshotScript(
  sources: Record<string, DependencySource<unknown>>,
  id = "__streamix_snapshot",
  prefix = "Atom snapshot",
): string {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) {
    throw new Error("Streamix snapshot element id must contain only letters, numbers, underscores, or hyphens");
  }
  return `<script id="${id}" type="application/json">${ɵserializeAtomSnapshot(sources, prefix)}</script>`;
}

/** @internal */
export function ɵhydrateAtomSnapshotFromDocument(
  targets: Record<string, Writable<unknown>>,
  id = "__streamix_snapshot",
  documentRoot: Pick<Document, "getElementById"> | undefined = typeof document === "undefined" ? undefined : document,
  prefix = "Atom snapshot",
): void {
  if (!documentRoot) throw new Error("Cannot hydrate a Streamix snapshot without a document");
  const element = documentRoot.getElementById(id);
  if (!element) throw new Error(`Missing Streamix snapshot element: #${id}`);
  ɵhydrateAtomPayload(targets, ɵparseAtomSnapshot(element.textContent ?? ""), prefix);
  element.remove();
}
