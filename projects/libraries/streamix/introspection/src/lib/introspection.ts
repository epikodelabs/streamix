import {
  __streamixRuntime as internalRuntime,
  __StreamixWeakKeyMap,
  installStreamixIntrospection,
  setRuntimeInstrumentationEnabled,
  streamixDevtoolsEnabled,
  streamixDevtoolsSnapshot,
  subscribeStreamixDevtools,
  type StreamixDevtoolsEvent,
  type StreamixSourceMetadata,
  type StreamixLifetimeSpan,
} from '@epikodelabs/streamix';
// Evaluating the real diagnostics ledger is part of this module's install.
import './diagnostics';

export type { StreamixSourceMetadata, StreamixLifetimeSpan };
export interface StreamixInspectionFilter { name?: string; file?: string; kind?: string; }
/** Constant-space counters for events observed since this object was instrumented. */
export interface StreamixEmissionMetrics {
  readonly total: number;
  readonly errors: number;
  readonly completed: number;
  readonly cancelled: number;
}
export interface StreamixObjectDetails {
  readonly id: number;
  readonly name: string;
  readonly kind: string;
  readonly source: StreamixSourceMetadata;
  readonly state: string;
  readonly value: string;
  readonly subscribers: number;
  readonly emitted: number;
  readonly innerLifetimes: readonly StreamixOperatorLifetime[];
  readonly metrics: StreamixEmissionMetrics;
  readonly owner?: number;
  readonly target?: number;
  readonly dependencies: readonly number[];
  readonly consumers: readonly number[];
  readonly composition: readonly number[];
  readonly pipeline?: boolean;
  readonly pipedSource?: boolean;
  readonly members: readonly { name: string; id?: number; state: string }[];
  readonly error?: string;
}
export interface StreamixEmissionLifetime {
  readonly id: number;
  readonly emission: number;
  readonly durationMs: number;
  readonly queueMs: number;
  readonly firstOutputMs?: number;
  readonly outputs: number;
  readonly outcome: 'complete' | 'cancel' | 'error' | 'dropped';
}
export interface StreamixLifetimeOperator {
  readonly id: number;
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
}
export interface StreamixOperatorLifetime {
  readonly operator: StreamixLifetimeOperator;
  readonly lifetime: StreamixEmissionLifetime;
}
export interface StreamixInspectionEvent { readonly id: number; readonly name: string; readonly kind: string; readonly time: number; readonly objectKind?: StreamixSourceMetadata['kind']; readonly ownerName?: string; readonly emission?: number; readonly lifetime?: StreamixEmissionLifetime; readonly operator?: StreamixLifetimeOperator; readonly pullMs?: number; readonly value?: string; readonly error?: string; }
export interface StreamixInspectorAPI {
  inspect(filter?: StreamixInspectionFilter): readonly StreamixObjectDetails[];
  details(id: number): StreamixObjectDetails | undefined;
  observe(callback: (event: StreamixInspectionEvent) => void): () => void;
  trace(): readonly StreamixInspectionEvent[];
}
declare global { interface Window { __streamix?: StreamixInspectorAPI; } }

type Entry = { id: number; ref: WeakRef<object>; source: StreamixSourceMetadata; owner?: number; composition: number[]; innerLifetimes?: Map<number, StreamixOperatorLifetime>; inputs?: number; metrics: { total: number; errors: number; completed: number; cancelled: number }; latest?: string; state?: string; target?: number; subscriptions?: Set<number> };
const identities = new WeakMap<object, Entry>();
const entries = new Map<number, Entry>();
// Finalization releases metadata without retaining the inspected object. The
// incremental sweep also covers environments where collection is delayed.
const finalized = new FinalizationRegistry<number>(id => { entries.delete(id); });
let sweep: IterableIterator<[number, Entry]> | undefined;
function pruneEntries(): void {
  sweep ??= entries.entries();
  for (let count = 0; count < 16; count++) {
    const next = sweep.next();
    if (next.done) { sweep = undefined; break; }
    const [id, entry] = next.value;
    if (!entry.ref.deref()) entries.delete(id);
  }
}
const definitions = new WeakMap<object, Entry>();
const pipelines = new WeakMap<object, readonly object[]>();
const pipelineUsers = new WeakMap<object, Set<number>>();
const listeners = new Set<(event: StreamixInspectionEvent) => void>();
let sequence = 0;
let enabled = false;
/** Bounded chronological history as a ring: appending at capacity overwrites
 * the oldest slot instead of shifting a 1000-entry array per event. */
const traceCapacity = 1000;
const events: StreamixInspectionEvent[] = new Array(traceCapacity);
let eventStart = 0;
let eventCount = 0;
function traceSnapshot(): readonly StreamixInspectionEvent[] {
  const snapshot = new Array<StreamixInspectionEvent>(eventCount);
  for (let index = 0; index < eventCount; index++) {
    snapshot[index] = events[(eventStart + index) % traceCapacity];
  }
  return Object.freeze(snapshot);
}
// Registration fires before a factory finishes attaching its API: atom()
// installs next()/set() after the base instance registers. Defer discovery
// until the next inspector read, when the node's shape is final. Compiler
// metadata registered in the meantime wins; the pending node is then skipped
// because identities already holds it.
const pendingDiscovery = new __StreamixWeakKeyMap<true>();
const object = (value: unknown): value is object => value !== null && (typeof value === 'object' || typeof value === 'function');

/** Bounded, getter-free previews. Inspecting an object must not execute user
 * getters or serialization hooks. Arrays keep their shape, special values stay
 * distinguishable, and both omitted entries and the overall length cap are
 * marked instead of silently disappearing. */
export function streamixPreview(value: unknown): string {
  const seen = new WeakSet<object>();
  const sizeOf = (prototype: object, instance: object): number | string => {
    const getter = Object.getOwnPropertyDescriptor(prototype, 'size')?.get;
    return getter ? Reflect.apply(getter, instance, []) as number : '?';
  };
  const summarize = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return v.length > 240 ? v.slice(0, 239) + '…' : v;
    if (typeof v === 'bigint') return `[bigint ${String(v)}]`;
    if (typeof v === 'symbol') return `[symbol ${String(v)}]`;
    if (typeof v === 'number' && !Number.isFinite(v)) return `[${String(v)}]`;
    if (typeof v === 'undefined') return '[undefined]';
    if (typeof v === 'function') return '[function]';
    if (!object(v)) return v;
    if (seen.has(v)) return '[circular]';
    if (depth === 0) return Array.isArray(v) ? '[Array]' : '[Object]';
    seen.add(v);
    if (v instanceof Date) {
      let iso: string;
      try { iso = Reflect.apply(Date.prototype.toISOString, v, []); }
      catch { iso = 'invalid'; }
      return `[Date ${iso}]`;
    }
    if (v instanceof Map) return `[Map size=${sizeOf(Map.prototype, v)}]`;
    if (v instanceof Set) return `[Set size=${sizeOf(Set.prototype, v)}]`;
    if (Array.isArray(v)) {
      const shown = Math.min(v.length, 12);
      const result: unknown[] = [];
      for (let index = 0; index < shown; index++) result.push(summarize(v[index], depth - 1));
      if (v.length > shown) result.push(`[+${v.length - shown} more]`);
      return result;
    }
    const keys = Object.keys(v);
    const result: Record<string, unknown> = {};
    for (const key of keys.slice(0, 12)) {
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      result[key] = descriptor && 'value' in descriptor ? summarize(descriptor.value, depth - 1) : '[getter]';
    }
    if (keys.length > 12) result['…'] = `[+${keys.length - 12} more]`;
    return result;
  };
  try {
    if (typeof value === 'string') return value.length > 240 ? value.slice(0, 239) + '…' : value;
    const summary = summarize(value, 2);
    // Primitive markers (Date, Map, NaN, …) read better unquoted; containers
    // serialize as JSON-like text.
    const preview = typeof summary === 'string' ? summary : JSON.stringify(summary) ?? String(value);
    return preview.length > 240 ? preview.slice(0, 239) + '…' : preview;
  } catch { return '[unavailable]'; }
}
function publish(entry: Entry, kind: string, value?: unknown, error?: unknown, pullMs?: number, count?: number,
  valuePresent = value !== undefined): void {
  const emission = count ?? entry.metrics.total;
  const event = Object.freeze({ id: entry.id, name: entry.source.name, kind, time: Date.now(), objectKind: entry.source.kind,
    ...(pullMs === undefined ? {} : { pullMs }),
    ...((kind === 'next' || kind === 'change') && emission > 0 ? { emission } : {}),
    ...(valuePresent ? { value: streamixPreview(value) } : {}),
    ...(error !== undefined ? { error: error instanceof Error ? error.message.slice(0, 240) : streamixPreview(error) } : {}) });
  appendEvent(event);
}
function appendEvent(event: StreamixInspectionEvent): void {
  pruneEntries();
  if (eventCount < traceCapacity) {
    events[(eventStart + eventCount) % traceCapacity] = event;
    eventCount++;
  } else {
    events[eventStart] = event;
    eventStart = (eventStart + 1) % traceCapacity;
  }
  for (const listener of [...listeners]) { try { listener(event); } catch { /* observer isolation */ } }
}

function immutableMetadata(source: StreamixSourceMetadata): StreamixSourceMetadata {
  return Object.freeze({ ...source, ...(source.members ? { members: Object.freeze(Object.fromEntries(
    Object.entries(source.members).map(([key, value]) => [key, immutableMetadata(value)]))) } : {}) });
}
function idOf(node: object): number | undefined { return identities.get(node)?.id; }
function ids(nodes: Iterable<object>): number[] { return [...nodes].map(idOf).filter((id): id is number => id !== undefined); }
function recordEmission(entry: Entry): void { entry.metrics.total++; }
/** One outcome into an entry's counters; used for record-less nodes and definition aggregates. */
function recordOutcome(entry: Entry, kind: string): void {
  if (kind === 'next') recordEmission(entry);
  else if (kind === 'error') entry.metrics.errors++;
  else if (kind === 'complete') entry.metrics.completed++;
  else if (kind === 'cancel') entry.metrics.cancelled++;
}
function emissionMetrics(entry: Entry): StreamixEmissionMetrics {
  return Object.freeze({ ...entry.metrics });
}
function details(id: number): StreamixObjectDetails | undefined {
  const entry = entries.get(id);
  const node = entry?.ref.deref() as any;
  if (!entry || !node) { entries.delete(id); return undefined; }
  const scopeState = entry.source.kind === 'scope' ? internalRuntime.diagnostics.scopeState(node) : undefined;
  if ((entry.source.kind === 'scope' ? scopeState?.disposed === true : node.disposed === true) ||
      (entry.source.kind === 'subscription' && node.unsubscribed === true)) {
    entries.delete(id); return undefined;
  }
  const cached = internalRuntime.diagnostics.atomState(node);
  const execution = internalRuntime.diagnostics.executions.describe(node);
  const flow = internalRuntime.diagnostics.flowState(node);
  const scopeMembers = scopeState?.members ?? Object.keys(entry.source.members ?? {}).map(name => ({ name, value: undefined }));
  const memberCount = scopeMembers.length;
  // Record-backed nodes take their counters from the runtime's own record;
  // record-less nodes (atoms, deriveds, definitions) use the ledger counters.
  const metrics = execution
    ? Object.freeze({ total: execution.emitted, errors: execution.errors, completed: execution.completed, cancelled: execution.cancelled })
    : emissionMetrics(entry);
  return Object.freeze({ id, name: entry.source.kind !== 'operator' && typeof node !== 'function' && typeof node.name === 'string' ? node.name : entry.source.name,
    kind: entry.source.kind, source: entry.source,
    state: entry.source.kind === 'subscription' ? 'subscribed'
      // A scope is a live container the moment it exists and leaves the
      // listing when disposed, so every listed scope is live; the member
      // count is the useful detail to surface in the state pill.
      : entry.source.kind === 'scope' ? (memberCount ? `live · ${memberCount} members` : 'live')
      // A recoverable failure stays visible while its restartable execution
      // is still active; the next emission clears this state.
      : execution?.lastExit === 'error' ? 'error'
      : execution?.active ? (flow?.awaitingNext ? 'awaiting source' : 'running')
      : execution?.lastExit ?? entry.state ?? (flow?.started === false ? 'idle' : cached?.hasValue ? 'ready' : 'unevaluated'),
    value: entry.source.kind === 'subscription' ? 'subscription handle' : cached?.hasValue ? streamixPreview(cached.value) : entry.latest ?? (entry.source.kind === 'scope' ? 'scope' : 'unevaluated'),
    subscribers: flow?.subscribers ?? cached?.subscribers ?? 0, emitted: metrics.total,
    metrics,
    innerLifetimes: Object.freeze([...(entry.innerLifetimes?.values() ?? [])].sort((a, b) =>
      a.operator.file.localeCompare(b.operator.file) || a.operator.line - b.operator.line ||
      a.operator.column - b.operator.column || a.operator.id - b.operator.id)),
    target: entry.target,
    owner: entry.owner ?? (object(node.parent) ? idOf(node.parent) : undefined),
    dependencies: Object.freeze(ids(internalRuntime.graph.dependencies(node))),
    consumers: Object.freeze([...ids(internalRuntime.graph.dependents(node)), ...entry.subscriptions ?? []]),
    composition: Object.freeze([...entry.composition]),
    pipeline: pipelines.has(node),
    pipedSource: isPipedSource(node),
    members: Object.freeze(scopeMembers.map(({ name, value }) => ({ name, id: object(value) ? idOf(value) : undefined,
      state: object(value) && idOf(value) !== undefined ? 'materialized' : typeof value === 'function' ? 'method' : 'unevaluated' }))),
    error: cached?.error !== undefined ? (cached.error instanceof Error ? cached.error.message : streamixPreview(cached.error))
      : execution?.error !== undefined ? streamixPreview(execution.error) : undefined,
  });
}
export const streamixInspector: StreamixInspectorAPI = Object.freeze({
  inspect: (filter: StreamixInspectionFilter = {}) => {
    flushPendingDiscovery();
    return [...entries.keys()].map(details).filter((row): row is StreamixObjectDetails =>
    !!row && (!filter.name || row.name.includes(filter.name)) && (!filter.file || row.source.file.includes(filter.file)) &&
    (!filter.kind || row.kind === filter.kind));
  },
  details: (id: number) => { flushPendingDiscovery(); return details(id); },
  observe: (callback: (event: StreamixInspectionEvent) => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
  trace: () => { flushPendingDiscovery(); return traceSnapshot(); },
});

/** Marker identity for events that describe no runtime node. */
const devtoolsTraceNode: object = { kind: 'devtools' };

/** Called only by instrumented entry points; does nothing in production or SSR.
 * Activation backfills existing graph nodes and registered flows into the
 * listing without evaluating them, but it is only partly retroactive: state
 * readers are allocated when a node is created, so nodes created while
 * instrumentation was off have no historical values or executions to show.
 * Disposal releases their diagnostics; disabling capture only freezes what was
 * already recorded. The `introspection/activate` entry calls this before the
 * application entry's static imports run. */
export function enableStreamixIntrospection(): void {
  if (enabled || !streamixDevtoolsEnabled || typeof window === 'undefined' || typeof document === 'undefined') return;
  enabled = true;
  // The introspection flag is the single dev activation switch: it must also
  // arm runtime instrumentation, or flows created before/without accounting
  // never register (flowStates feeds discovery) and are invisible to the
  // inspector. Enable runs before application bootstrap in the virtual main.
  setRuntimeInstrumentationEnabled(true);
  window.__streamix = streamixInspector;
  // One subscription over the single runtime bus: graph lifecycle, execution
  // lifecycle, and devtools traces all arrive here in order.
  internalRuntime.events.observe(event => {
    if (event.kind === 'register') pendingDiscovery.set(event.node, true);
    if (event.kind === 'dispose') pendingDiscovery.delete(event.node);
    if (event.kind === 'flow') discoverFlow(event.node);
    const entry = identities.get(event.node);
    if (!entry) {
      // Events without a runtime node (devtools read/write/render lines) are
      // trace-only. Coordinator transport never reaches this bus; sources
      // deliver straight into their own coordinator buffers.
      if (event.label !== undefined) {
        appendEvent(Object.freeze({ id: 0, name: event.label.slice(0, 240), kind: event.kind, time: Date.now(),
          ...(event.value !== undefined ? { value: String(event.value).slice(0, 240) } : {}) }));
      }
      return;
    }
    switch (event.kind) {
      case 'register':
        // discoverRuntimeNode/__streamixDebug already publishes one register.
        return;
      case 'dependencies':
      case 'flow':
        publish(entry, event.kind);
        return;
      case 'dispose':
        __streamixDebugDispose(event.node);
        pipelines.delete(event.node);
        for (const id of entry.composition) {
          const child = entries.get(id);
          if (child?.owner === entry.id) {
            const other = [...entries.values()].find(candidate => candidate.id !== entry.id && candidate.composition.includes(id));
            if (other) child.owner = other.id;
            else entries.delete(id);
          }
        }
        return;
      case 'change':
        if ((entry.source.kind === 'atom' || entry.source.kind === 'derived') && !internalRuntime.diagnostics.flowState(event.node)) {
          recordEmission(entry);
        }
        // Flow and source entries publish every emission as an execution
        // 'next' event with the value. Their valueless 'change' would
        // duplicate each emission and let an always-ticking source flood the
        // trace with counter lines.
        if (entry.source.kind !== 'flow' && entry.source.kind !== 'source') {
          const cached = internalRuntime.diagnostics.atomState(event.node);
          if (cached?.hasValue) entry.latest = streamixPreview(cached.value);
          publish(entry, 'change', cached?.hasValue ? cached.value : undefined,
            undefined, undefined, undefined, cached?.hasValue === true);
        }
        return;
      case 'next':
      case 'complete':
      case 'cancel':
      case 'error': {
        entry.state = event.kind;
        // Nodes with an execution record are counted by the runtime itself;
        // the browser ledger counts only record-less nodes and mirrors the
        // aggregate onto the operator definition entry.
        const record = internalRuntime.diagnostics.executions.describe(event.node);
        if (!record) recordOutcome(entry, event.kind);
        if (event.kind === 'next') entry.latest = streamixPreview(event.value);
        const definition = definitions.get(event.node);
        if (definition) {
          recordOutcome(definition, event.kind);
          definition.state = event.kind === 'next' ? 'running' : event.kind;
          definition.latest = entry.latest;
        }
        publish(entry, event.kind, event.value, event.error ?? record?.error, event.pullMs, record?.emitted);
        if (event.kind !== 'next' && entry.source.kind === 'operator') entries.delete(entry.id);
        return;
      }
    }
  });
  // Register the observer before scanning so late activation cannot lose new
  // registrations; scanning never evaluates an atom or starts a flow.
  discoverExistingNodes();
  // Framework bridge events enter the same bus; seed the trace history first
  // so events recorded before introspection was enabled are not lost.
  const bridge = (event: StreamixDevtoolsEvent) =>
    internalRuntime.events.publish({ kind: event.type, node: devtoolsTraceNode, label: event.source });
  for (const event of streamixDevtoolsSnapshot()) bridge(event);
  subscribeStreamixDevtools(bridge);
}

let lifetimeSequence = 0;
/**
 * One terminal snapshot per outer emission; no payloads or unbounded history.
 * Measures wall-clock time from operator receipt, including projection and
 * downstream pull waits. Upstream buffering before receipt is not observable.
 * Dropped values have no inner execution; queueMs is time awaiting admission.
 */
export function __streamixBeginLifetime(operator: object): StreamixLifetimeSpan | undefined {
  if (!enabled) return undefined;
  const entry = identities.get(operator);
  if (!entry) return undefined;
  const name = Object.getOwnPropertyDescriptor(operator, 'name')?.value;
  const operatorInfo: StreamixLifetimeOperator = Object.freeze({ id: entry.id,
    name: typeof name === 'string' ? name : entry.source.name,
    file: entry.source.file, line: entry.source.line, column: entry.source.column });
  const id = ++lifetimeSequence;
  const emission = entry.inputs = (entry.inputs ?? 0) + 1;
  const received = performance.now();
  let started: number | undefined, firstOutputMs: number | undefined;
  let outputs = 0, finished = false;
  return {
    start() { if (!finished) started ??= performance.now(); },
    output() {
      if (finished) return;
      firstOutputMs ??= Math.max(0, performance.now() - received);
      outputs++;
    },
    finish(outcome) {
      if (finished) return;
      finished = true;
      const end = performance.now();
      const lifetime = Object.freeze({ id, emission, durationMs: Math.max(0, end - received),
        queueMs: Math.max(0, (started ?? end) - received), firstOutputMs, outputs, outcome });
      const summary = Object.freeze({ operator: operatorInfo, lifetime });
      (entry.innerLifetimes ??= new Map()).set(entry.id, summary);
      const seen = new Set<number>([entry.id]);
      let owner = entry.owner === undefined ? undefined : entries.get(entry.owner);
      while (owner && !seen.has(owner.id)) {
        (owner.innerLifetimes ??= new Map()).set(entry.id, summary);
        seen.add(owner.id);
        owner = owner.owner === undefined ? undefined : entries.get(owner.owner);
      }
      appendEvent(Object.freeze({ id: entry.id, name: entry.source.name, kind: 'lifetime', time: Date.now(), objectKind: entry.source.kind,
        ownerName: entry.owner === undefined ? undefined : entries.get(entry.owner)?.source.name, emission, lifetime, operator: operatorInfo }));
    },
  };
}

function isPipedSource(node: object): boolean {
  if (pipelines.has(node)) return false;
  const users = pipelineUsers.get(node);
  if (!users) return false;
  for (const id of users) {
    const pipeline = entries.get(id)?.ref.deref();
    if (!pipeline || (pipeline as { disposed?: boolean }).disposed) users.delete(id);
  }
  return users.size > 0;
}

/** Classify only known Streamix objects. Never call .value or .subscribe. */
function discoverRuntimeNode(node: object): void {
  if (identities.has(node)) return;
  const type = (node as { type?: unknown }).type;
  if (type !== 'atom' && type !== 'scope') return;
  const kind: StreamixSourceMetadata['kind'] = type === 'scope' ? 'scope'
    : internalRuntime.hasFlow(node) ? 'flow'
    : typeof (node as { next?: unknown }).next === 'function' ? 'atom' : 'derived';
  const origin = internalRuntime.diagnostics.originOf(node);
  const explicitName = (node as { name?: unknown }).name;
  const name = typeof explicitName === 'string' && explicitName
    ? explicitName : origin?.fn || kind;
  __streamixDebug(node, { kind, name, file: origin?.file ?? '[runtime]',
    line: origin?.line ?? 0, column: origin?.column ?? 0 });
}

/** Flows first register as atoms, then announce their flow diagnostics. */
function discoverFlow(node: object): void {
  discoverRuntimeNode(node);
  const entry = identities.get(node);
  if (entry?.source.kind === 'derived' && internalRuntime.hasFlow(node)) {
    __streamixDebug(node, { ...entry.source, kind: 'flow' });
  }
}

/** Backfill nodes created before the observer, including uncompiled libraries. */
function discoverExistingNodes(): void {
  for (const node of internalRuntime.graph.nodes()) discoverRuntimeNode(node);
  for (const { node } of internalRuntime.diagnostics.flows(internalRuntime.graph)) discoverFlow(node);
}

/** Classify nodes whose registration arrived before construction finished. */
function flushPendingDiscovery(): void {
  if (pendingDiscovery.size === 0) return;
  const pending = [...pendingDiscovery.keys()];
  for (const node of pending) pendingDiscovery.delete(node);
  for (const node of pending) discoverRuntimeNode(node);
}

/** Compiler helper: returns the exact input, preserving overloads and lazy semantics. */
export function __streamixDebug<T>(value: T, metadata: StreamixSourceMetadata): T {
  if (!enabled) enableStreamixIntrospection();
  if (!enabled || !object(value)) return value;
  let entry = identities.get(value);
  const listed = entry !== undefined && entries.has(entry.id);
  if (!entry) {
    entry = { id: ++sequence, ref: new WeakRef(value), source: immutableMetadata(metadata), composition: [],
      metrics: { total: 0, errors: 0, completed: 0, cancelled: 0 } };
    identities.set(value, entry);
    finalized.register(value, entry.id);
    entries.set(entry.id, entry);
  } else { entry.source = immutableMetadata(metadata); entries.set(entry.id, entry); }
  if (metadata.kind === 'scope') {
    const scope = value as any;
    for (const { name, value: member } of internalRuntime.diagnostics.scopeState(scope)?.members ?? []) {
      __streamixScopeMember(scope, name, member);
    }
  }
  const inputs = pipelines.get(value);
  if (inputs) {
    entry.composition = ids(inputs);
    for (const input of inputs) {
      const child = identities.get(input);
      if (child && child.owner === undefined && (child.source.kind === 'operator' || child.source.kind === 'source')) child.owner = entry.id;
    }
  }
  // One register line when the object enters the listing; later calls only
  // refresh metadata and must not re-announce it in the trace.
  if (!listed) publish(entry, 'register');
  return value;
}

/** Internal hooks are inactive unless an instrumented browser entry enables them. */
export function __streamixScopeMember(scope: object, key: PropertyKey, value: unknown): void {
  if (!enabled || !object(value)) return;
  const parent = identities.get(scope);
  if (!parent || (!(value as any).type || !['atom', 'scope'].includes((value as any).type))) return;
  const source = parent.source.members?.[String(key)] ?? { ...parent.source, members: undefined, name: parent.source.name + '.' + String(key),
    kind: (value as any).type === 'scope' ? 'scope' as const : 'atom' as const };
  const kind = (value as any).type === 'scope' ? 'scope' : internalRuntime.diagnostics.flowState(value) ? 'flow'
    : source.kind === 'source' || identities.get(value)?.source.kind === 'source' ? 'source'
    : typeof (value as any).next === 'function' ? 'atom' : 'derived';
  const members = source.members ?? identities.get(value)?.source.members;
  __streamixDebug(value, { ...source, kind, ...(members ? { members } : {}) });
  identities.get(value)!.owner = parent.id;
}
export function __streamixDebugDispose(node: object, kind = 'dispose'): void {
  if (!enabled) return;
  const entry = identities.get(node);
  if (!entry || !entries.has(entry.id)) return;
  publish(entry, kind);
  for (const input of pipelines.get(node) ?? []) pipelineUsers.get(input)?.delete(entry.id);
  entries.delete(entry.id);
  if (entry.target !== undefined) entries.get(entry.target)?.subscriptions?.delete(entry.id);
  for (const id of entry.subscriptions ?? []) {
    const subscription = entries.get(id);
    if (subscription) { publish(subscription, 'unsubscribe'); entries.delete(id); }
  }
  entry.subscriptions?.clear();
}

/** Preserve subscribe's receiver/signature and return the original subscription handle. */
export function __streamixSubscribe<T extends { subscribe: (...args: any[]) => any }>(
  source: T, metadata: StreamixSourceMetadata,
): T['subscribe'];
export function __streamixSubscribe<T extends { subscribe?: (...args: any[]) => any }>(
  source: T | null | undefined, metadata: StreamixSourceMetadata,
): T['subscribe'] | undefined;
export function __streamixSubscribe(
  source: { subscribe?: (...args: any[]) => any } | null | undefined,
  metadata: StreamixSourceMetadata,
): ((...args: any[]) => any) | undefined {
  const subscribe = source?.subscribe;
  if (typeof subscribe !== 'function') return undefined;
  return ((...args: any[]) => {
    const result = Reflect.apply(subscribe, source, args);
    __streamixDebug(result, metadata);
    if (object(result)) {
      const handle = identities.get(result);
      const target = source ? identities.get(source) : undefined;
      if (handle && target) {
        handle.target = target.id;
        (target.subscriptions ??= new Set()).add(handle.id);
        publish(handle, 'subscription');
        if ((source as any).disposed === true || (result as any).unsubscribed === true) __streamixDebugDispose(result, 'unsubscribe');
      }
    }
    return result;
  }) as (...args: any[]) => any;
}
export function __streamixPipeline(result: object, inputs: readonly unknown[]): void {
  if (!enabled) return;
  const previous = pipelines.get(result);
  const previousId = identities.get(result)?.id;
  if (previousId !== undefined) for (const input of previous ?? []) pipelineUsers.get(input)?.delete(previousId);
  pipelines.set(result, inputs.filter(object));
  discoverFlow(result);
  const entry = identities.get(result);
  if (entry) {
    for (const input of pipelines.get(result) ?? []) {
      let users = pipelineUsers.get(input);
      if (!users) pipelineUsers.set(input, users = new Set());
      users.add(entry.id);
    }
    __streamixDebug(result, entry.source);
  }
}
export function __streamixOperatorExecution(operator: object, iterator: object): void {
  if (!enabled) return;
  const definition = identities.get(operator);
  if (!definition) return;
  entries.set(definition.id, definition);
  __streamixDebug(iterator, definition.source);
  const execution = identities.get(iterator)!;
  execution.owner = definition.owner;
  definitions.set(iterator, definition);
}

// Self-install: evaluating this module swaps the core's inert `__streamix*`
// stubs for these real implementations. Lives at module scope (not in the
// entry facade) because bundlers may flatten re-export facades and skip
// their side effects. `enableStreamixIntrospection` remains the arm switch.
// Operator-iterator tracking installs itself from operator-execution.ts.
installStreamixIntrospection({
  debug: __streamixDebug,
  subscribe: __streamixSubscribe,
  scopeMember: __streamixScopeMember,
  debugDispose: __streamixDebugDispose,
  beginLifetime: __streamixBeginLifetime,
  pipeline: __streamixPipeline,
  operatorExecution: __streamixOperatorExecution,
});
