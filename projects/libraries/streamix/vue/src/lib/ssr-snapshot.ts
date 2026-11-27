import {
  type ɵAtomSnapshot,
  type ɵAtomSnapshotPayload,
  ɵcreateAtomSnapshot,
  ɵhydrateAtomPayload,
  ɵhydrateAtomSnapshot,
  ɵhydrateAtomSnapshotFromDocument,
  ɵparseAtomSnapshot,
  ɵrenderAtomSnapshotScript,
  ɵserializeAtomSnapshot,
} from '@epikodelabs/streamix';

/**
 * Serializes named atom values for a server-rendered document and applies a
 * validated payload back into writable atoms before client hydration.
 */
export type AtomSnapshot = ɵAtomSnapshot;
export type AtomSnapshotPayload = ɵAtomSnapshotPayload;

/** Captures current values and the final emissions of completed atoms. */
export const createAtomSnapshot = ɵcreateAtomSnapshot;

/** Applies a validated SSR payload to named writable atoms before hydration. */
export const hydrateAtomSnapshot = ɵhydrateAtomSnapshot;

/** Creates a JSON-safe, versioned SSR payload from named atom snapshots. */
export const serializeAtomSnapshot = ɵserializeAtomSnapshot;

/** Parses and validates a versioned SSR payload before client hydration. */
export const parseAtomSnapshot = ɵparseAtomSnapshot;

/** Validates matching server/client atom keys, then applies the payload. */
export const hydrateAtomPayload = ɵhydrateAtomPayload;

/** Produces a non-executable SSR payload element for Vue SSR. */
export const renderAtomSnapshotScript = ɵrenderAtomSnapshotScript;

/** Reads, validates, and applies the server snapshot before Vue mounts. */
export const hydrateAtomSnapshotFromDocument = ɵhydrateAtomSnapshotFromDocument;
