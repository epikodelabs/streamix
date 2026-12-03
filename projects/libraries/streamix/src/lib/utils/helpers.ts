import type { Readable } from "../atoms/atom";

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
