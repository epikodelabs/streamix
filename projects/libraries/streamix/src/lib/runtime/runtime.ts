/** Internal process-local reactive core: graph, scheduling, invalidation, and the event bus. */
import { runtimeScheduling, RuntimeScheduling, type SchedulableNode } from "./scheduling";
import { RuntimeEventBus } from "./events";
import { isRuntimeInstrumentationEnabled } from "./instrumentation";
import type { RuntimeOrigin } from "./origin";
import { WeakKeyMap } from "./weak-key-map";

export type RuntimeNode = object;
export type { RuntimeEvent, RuntimeEventKind, RuntimeEventBus } from "./events";

/** Exit kind of a finished execution. */
export type FlowExit = "complete" | "cancel" | "error";

/** Frozen aggregate of execution accounting, for diagnostics consumers. */
export interface FlowExecutionSnapshot {
  readonly active: number;
  readonly started: number;
  readonly completed: number;
  readonly cancelled: number;
  readonly failed: number;
  readonly emitted: number;
}

/** Frozen per-node view of execution accounting, for diagnostics consumers. */
export interface ExecutionRecordSnapshot {
  readonly node: RuntimeNode;
  readonly name?: string;
  readonly origin?: RuntimeOrigin;
  readonly active: boolean;
  readonly runs: number;
  readonly emitted: number;
  readonly completed: number;
  readonly cancelled: number;
  readonly errors: number;
  readonly lastExit?: FlowExit;
  readonly lastError?: unknown;
  /** Error of the current or most recently finished run; cleared on restart. */
  readonly error?: unknown;
}

/** Producer state read without subscribing, pulling, or evaluating a formula. */
export interface FlowDiagnosticsState {
  readonly started: boolean;
  readonly awaitingNext: boolean;
  readonly subscribers: number;
  readonly hasValue: boolean;
  readonly value: unknown;
}

export interface AtomStateReader {
  hasValue: boolean;
  value: unknown;
  subscribers: number;
  error: unknown;
}

/** One live flow as listed by the diagnostics port. */
export interface FlowSnapshot extends FlowDiagnosticsState {
  readonly node: RuntimeNode;
  readonly origin?: RuntimeOrigin;
  readonly execution?: ExecutionRecordSnapshot;
  readonly dependencies: readonly RuntimeNode[];
  readonly dependents: readonly RuntimeNode[];
}

/** Per-node diagnostics merged from the graph, the scheduler, and execution records. */
export interface NodeDiagnostics extends Omit<ExecutionRecordSnapshot, "error"> {
  /** Scheduler depth (shallow dependencies first). Present only for schedulable nodes. */
  readonly depth?: number;
  /** True when invalidation work is queued but not flushed yet. */
  readonly queued: boolean;
  /** Current upstream dependency count from the graph. */
  readonly dependencies: number;
  /** Current downstream dependent count from the graph. */
  readonly dependents: number;
}

/** One frozen introspection snapshot of the whole runtime. */
export interface RuntimeInspection {
  readonly graph: { readonly nodes: number };
  readonly scheduler: {
    readonly pending: number;
    readonly paused: boolean;
    readonly transactionDepth: number;
    readonly epoch: number;
  };
  readonly executions: FlowExecutionSnapshot;
  readonly nodes: readonly NodeDiagnostics[];
}

/** Execution accounting surface the runtime and diagnostics consumers rely on. */
export interface RuntimeExecutionsPort {
  activeTokenOf(node: RuntimeNode): number | undefined;
  start(node: RuntimeNode, name?: string, origin?: RuntimeOrigin): number;
  next(node: RuntimeNode, token: number): void;
  /** Records a recoverable failure on an execution that remains active. */
  error(node: RuntimeNode, token: number, error: unknown): void;
  finish(node: RuntimeNode, token: number, exit: FlowExit, error?: unknown): void;
  describe(node: RuntimeNode): ExecutionRecordSnapshot | undefined;
  snapshotEntries(): readonly ExecutionRecordSnapshot[];
  snapshot(): FlowExecutionSnapshot;
  forget(node: RuntimeNode): void;
}

/**
 * All diagnostics-only runtime state: origins, per-node state readers, and
 * execution records. Owns no reactive behavior — disposing the runtime must
 * stay correct with a no-op port installed. The real implementation ships in
 * the introspection entry and is swapped in via
 * {@link installRuntimeDiagnostics} when that entry is imported.
 */
/** Read-only scope member view used by development tools; never evaluates properties. */
export interface ScopeDiagnosticsState {
  readonly disposed: boolean;
  readonly members: readonly { readonly name: string; readonly value: unknown }[];
}

export interface RuntimeDiagnosticsPort {
  readonly executions: RuntimeExecutionsPort;
  captureOrigin(node: RuntimeNode, origin: RuntimeOrigin): void;
  originOf(node: RuntimeNode): RuntimeOrigin | undefined;
  registerAtomState(node: RuntimeNode, read: () => AtomStateReader): void;
  atomState(node: RuntimeNode): AtomStateReader | undefined;
  registerScopeState(node: RuntimeNode, read: () => ScopeDiagnosticsState): void;
  scopeState(node: RuntimeNode): ScopeDiagnosticsState | undefined;
  registerFlow(node: RuntimeNode, state: () => FlowDiagnosticsState): void;
  flowState(node: RuntimeNode): FlowDiagnosticsState | undefined;
  flows(graph: RuntimeGraph): readonly FlowSnapshot[];
  inspect(runtime: StreamixRuntime): RuntimeInspection;
  dispose(node: RuntimeNode): void;
}

const NOOP_EXECUTION_SNAPSHOT: FlowExecutionSnapshot = Object.freeze({
  active: 0, started: 0, completed: 0, cancelled: 0, failed: 0, emitted: 0,
});

class NoopRuntimeDiagnostics implements RuntimeDiagnosticsPort {
  readonly executions: RuntimeExecutionsPort = {
    activeTokenOf: () => undefined,
    start: () => 0,
    next: () => {},
    error: () => {},
    finish: () => {},
    describe: () => undefined,
    snapshotEntries: () => [],
    snapshot: () => NOOP_EXECUTION_SNAPSHOT,
    forget: () => {},
  };
  captureOrigin(): void {}
  originOf(): undefined { return undefined; }
  registerAtomState(): void {}
  atomState(): undefined { return undefined; }
  registerScopeState(): void {}
  scopeState(): undefined { return undefined; }
  registerFlow(): void {}
  flowState(): undefined { return undefined; }
  flows(): readonly FlowSnapshot[] { return []; }
  /** Graph and scheduler totals stay truthful; node rows need the introspection entry. */
  inspect(runtime: StreamixRuntime): RuntimeInspection {
    return Object.freeze({
      graph: Object.freeze({ nodes: runtime.graph.size }),
      scheduler: Object.freeze({
        pending: runtime.scheduling.scheduler.pending ?? 0,
        paused: runtime.scheduling.scheduler.isPaused === true,
        transactionDepth: runtime.scheduling.transactionDepth,
        epoch: runtime.scheduling.publicationEpoch,
      }),
      executions: NOOP_EXECUTION_SNAPSHOT,
      nodes: Object.freeze([]),
    });
  }
  dispose(): void {}
}

/** Swap in the real diagnostics port; called by the introspection entry. */
export function installRuntimeDiagnostics(port: RuntimeDiagnosticsPort): void {
  internalRuntime.diagnostics = port;
}

/** One live execution observed by diagnostics: accounting plus bus events. */
export interface ExecutionSpan {
  /** True when execution events are published on the bus; callers may skip timing work otherwise. */
  readonly reports: boolean;
  /** Records one emitted value. `requestedAt` is the pull-start `performance.now()` timestamp. */
  next(value: unknown, requestedAt?: number): void;
  /**
   * Records a failure that does not close the execution. A recoverable flow
   * keeps its producer session for a dependency-triggered restart, so closing
   * the span here would strand the diagnostics record.
   */
  error(error: unknown): void;
  /** Closes the execution: the token is retired and the exit event published. */
  finish(exit: FlowExit, error?: unknown): void;
}

const INACTIVE_EXECUTION: ExecutionSpan = {
  reports: false,
  next() {},
  error() {},
  finish() {},
};

interface ProvisionalRegistration {
  readonly node: RuntimeNode;
  readonly origin?: RuntimeOrigin;
  dependencies?: Set<RuntimeNode>;
}

interface ProvisionalFrame {
  nodes: ProvisionalRegistration[];
  objects: object[];
  callbacks: Array<() => void>;
  committed: boolean;
  released: boolean;
}

export class StreamixRuntime {
  readonly graph = new RuntimeGraph();
  readonly events = new RuntimeEventBus();
  /** Diagnostics-only state; the reactive core never reads it. */
  diagnostics: RuntimeDiagnosticsPort = new NoopRuntimeDiagnostics();
  readonly root = Object.freeze({ type: "root" as const });
  private readonly flowNodes = new WeakSet<RuntimeNode>();
  private readonly invalidators = new WeakMap<RuntimeNode, () => void>();
  /** Nodes that can report whether they currently have an active consumer. */
  private readonly demandReaders = new WeakMap<RuntimeNode, () => boolean>();
  /** Demand reads are cached until a subscription or edge changes. */
  private demandEpoch = 0;
  private readonly demandCache = new WeakMap<RuntimeNode, { epoch: number; demanded: boolean }>();
  private readonly provisional = new WeakMap<RuntimeNode, ProvisionalRegistration>();
  private readonly provisionalObjects = new WeakSet<object>();
  private provisioning?: ProvisionalFrame;
  private readonly schedulables = new WeakMap<RuntimeNode, SchedulableNode>();
  /** Last publication epoch that emitted a graph change event per node. */
  private readonly changedEpoch = new WeakMap<RuntimeNode, number>();

  /** Record a flow-backed atom's identity. Unconditional: the graph 'change'
   * dedupe in `changed()` must not depend on instrumentation being enabled. */
  markFlowNode(node: RuntimeNode): void {
    this.flowNodes.add(node);
  }

  /** True when the node is a flow-backed atom (used to dedupe emissions). */
  hasFlow(node: RuntimeNode): boolean {
    return this.flowNodes.has(node);
  }

  constructor(readonly scheduling: RuntimeScheduling = new RuntimeScheduling()) {}

  /** @internal Build render-local state without retaining it in runtime registries. */
  provision<T>(factory: () => T): { value: T; commit(): void } {
    const previous = this.provisioning;
    const frame: ProvisionalFrame = {
      nodes: [],
      objects: [],
      callbacks: [],
      committed: false,
      released: false,
    };
    this.provisioning = frame;
    let value: T;
    try {
      value = factory();
    } catch (error) {
      this.provisioning = previous;
      this.releaseProvisional(frame);
      throw error;
    }
    this.provisioning = previous;
    // A committed render runs its layout effect before this microtask. If the
    // render is discarded or yields instead, the provisional instances were
    // never adopted and are safe to release.
    queueMicrotask(() => this.releaseProvisional(frame));
    return { value, commit: () => {
      if (frame.committed || frame.released) return;
      frame.committed = true;
      const live = frame.nodes.filter(entry => this.provisional.get(entry.node) === entry);
      for (const entry of live) {
        this.provisional.delete(entry.node);
        this.register(entry.node, this.schedulables.get(entry.node), entry.origin);
      }
      for (const entry of live) if (entry.dependencies) this.dependencies(entry.node, entry.dependencies);
      for (const callback of frame.callbacks) callback();
      // A source can change while React has yielded this render. Recheck
      // provisional formulas after their graph edges become active.
      for (const entry of live) this.invalidators.get(entry.node)?.();
      frame.nodes.length = 0;
      frame.objects.length = 0;
      frame.callbacks.length = 0;
    } };
  }

  /** Release instances from a render that never reached its layout effects. */
  private releaseProvisional(frame: ProvisionalFrame): void {
    if (frame.committed || frame.released) return;
    frame.released = true;
    for (const entry of frame.nodes) {
      if (this.provisional.get(entry.node) !== entry) continue;
      this.provisional.delete(entry.node);
      const disposable = entry.node as RuntimeNode & { dispose?: () => void };
      if (typeof disposable.dispose === "function") {
        try { disposable.dispose(); } catch { /* Keep releasing the rest. */ }
      } else {
        this.dispose(entry.node);
      }
    }
    for (const value of frame.objects) {
      if (!this.provisionalObjects.has(value)) continue;
      this.provisionalObjects.delete(value);
      const disposable = value as { dispose?: () => void };
      if (typeof disposable.dispose === "function") {
        try { disposable.dispose(); } catch { /* Keep releasing the rest. */ }
      }
    }
    frame.nodes.length = 0;
    frame.objects.length = 0;
    frame.callbacks.length = 0;
  }

  /** @internal Scope/introspection attachment follows the same commit boundary. */
  afterCommit(callback: () => void): void {
    if (this.provisioning) this.provisioning.callbacks.push(callback);
    else callback();
  }

  /** @internal Mark a scope so its children can attach without rooting the scope. */
  provisionalObject(value: object): void {
    if (!this.provisioning) return;
    this.provisionalObjects.add(value);
    this.provisioning.objects.push(value);
  }

  /** @internal Includes provisional sources without exposing them in the graph. */
  isProvisional(value: object): boolean { return this.provisional.has(value) || this.provisionalObjects.has(value); }
  isKnown(value: object): boolean { return this.graph.has(value) || this.provisional.has(value); }

  /** @internal Flow diagnostics retain readers strongly and must wait for commit. */
  registerFlow(node: RuntimeNode, read: () => FlowDiagnosticsState): void {
    this.afterCommit(() => { if (!this.provisional.has(node)) this.diagnostics.registerFlow(node, read); });
  }

  /** Register a node, optionally linking its scheduler state and creation site for diagnostics. */
  register(node: RuntimeNode, schedulable?: SchedulableNode, origin?: RuntimeOrigin): void {
    if (schedulable) this.schedulables.set(node, schedulable);
    if (this.provisioning) {
      const entry = { node, origin };
      this.provisional.set(node, entry);
      this.provisioning.nodes.push(entry);
      return;
    }
    this.graph.register(node);
    if (origin) this.diagnostics.captureOrigin(node, origin);
    this.events.publish({ kind: "register", node });
  }

  /** The scheduler-owned state of a node, when it has one. */
  schedulableOf(node: RuntimeNode): SchedulableNode | undefined {
    return this.schedulables.get(node);
  }

  dependencies(node: RuntimeNode, sources: Iterable<RuntimeNode>): void {
    const provisional = this.provisional.get(node);
    if (provisional) { provisional.dependencies = new Set(sources); return; }
    if (this.graph.replace(node, sources)) this.demandChanged();
    this.events.publish({ kind: "dependencies", node });
  }

  /** Register a graph-managed derived invalidator, not a public subscription. */
  onInvalidate(node: RuntimeNode, invalidate: () => void): () => void {
    this.invalidators.set(node, invalidate);
    return () => {
      if (this.invalidators.get(node) === invalidate) this.invalidators.delete(node);
    };
  }

  /**
   * Register whether a node currently has an active consumer. A derived node
   * is demanded when it has subscribers or when any downstream dependent is
   * demanded; dormant nodes keep their edges but skip eager recomputation.
   */
  registerDemandReader(node: RuntimeNode, read: () => boolean): () => void {
    this.demandReaders.set(node, read);
    this.demandChanged();
    return () => {
      if (this.demandReaders.get(node) === read) {
        this.demandReaders.delete(node);
        this.demandChanged();
      }
    };
  }

  /** Invalidate cached demand after a subscription or graph-edge change. */
  demandChanged(): void {
    this.demandEpoch++;
  }

  /** True when a node or one of its graph dependents has an active consumer. */
  hasDemand(node: RuntimeNode, seen = new Set<RuntimeNode>()): boolean {
    const cached = this.demandCache.get(node);
    if (cached?.epoch === this.demandEpoch) return cached.demanded;
    if (seen.has(node)) return false;
    seen.add(node);
    const demanded = this.demandReaders.get(node)?.() === true
      || [...this.graph.dependents(node)].some(dependent => this.hasDemand(dependent, seen));
    this.demandCache.set(node, { epoch: this.demandEpoch, demanded });
    return demanded;
  }

  /**
   * Invalidate graph dependents without publishing a value change. Dormant
   * derived nodes skip recomputation but must still mark their dependents
   * dirty so a later read recomputes the chain.
   */
  invalidateDownstream(source: RuntimeNode): void {
    this.graph.forEachDependent(source, dependent => {
      if (!this.graph.hasDependency(dependent, source)) return;
      this.invalidators.get(dependent)?.();
    });
  }

  /** Publish a committed value change to current graph dependents. */
  changed(source: RuntimeNode): void {
    if (this.provisional.has(source)) return;
    // Flows report emissions as execution 'next' events; the valueless graph
    // 'change' would double-count each emission in diagnostics consumers.
    // Within one publication epoch a node publishes at most one change event;
    // dependents are still invalidated on every call.
    const epoch = this.scheduling.isPublicationEpochOpen()
      ? this.scheduling.publicationEpoch
      : undefined;
    if (this.events.observed && !this.hasFlow(source) &&
        (epoch === undefined || this.changedEpoch.get(source) !== epoch)) {
      if (epoch !== undefined) this.changedEpoch.set(source, epoch);
      this.events.publish({ kind: "change", node: source });
    }
    // Iterate the live downstream set: every dependent runs an idempotent
    // invalidation, so visiting an entry added mid-broadcast is harmless, and
    // Set iteration skips entries an earlier invalidation removed. This saves
    // the snapshot allocation `dependents()` would make on every write.
    this.graph.forEachDependent(source, dependent => {
      // Edges may be replaced during an earlier invalidation.
      if (!this.graph.hasDependency(dependent, source)) return;
      this.invalidators.get(dependent)?.();
    });
  }

  dispose(node: RuntimeNode): void {
    this.provisional.delete(node);
    this.diagnostics.dispose(node);
    this.invalidators.delete(node);
    this.demandReaders.delete(node);
    this.demandChanged();
    this.graph.remove(node);
    this.events.publish({ kind: "dispose", node });
  }

  /**
   * Opens one execution of a node: accounting token, bus events, or neither.
   * Returns a shared no-op span when instrumentation is off and the bus is
   * unobserved, so an unobserved production emission allocates nothing.
   */
  beginExecution(node: RuntimeNode, name?: string, origin?: RuntimeOrigin): ExecutionSpan {
    if (this.provisional.has(node)) return INACTIVE_EXECUTION;
    const accounting = isRuntimeInstrumentationEnabled();
    if (!accounting && !this.events.observed) return INACTIVE_EXECUTION;
    const observed = this.events.observed;
    // Accounting auto-finishes a displaced execution as 'cancel'; publish the
    // matching terminal event so the trace never disagrees with the record.
    const displaced = accounting ? this.diagnostics.executions.activeTokenOf(node) : undefined;
    const token = accounting ? this.diagnostics.executions.start(node, name, origin) : 0;
    if (displaced !== undefined && observed) {
      this.events.publish({ node, generation: displaced, kind: "cancel" });
    }
    const executions = this.diagnostics.executions;
    const events = this.events;
    return {
      reports: observed,
      next(value: unknown, requestedAt?: number): void {
        if (accounting) executions.next(node, token);
        if (observed) events.publish({ node, generation: token, kind: "next", value,
          ...(requestedAt !== undefined ? { pullMs: Math.max(0, performance.now() - requestedAt) } : {}) });
      },
      error(error: unknown): void {
        if (accounting) executions.error(node, token, error);
        if (observed) events.publish({ node, generation: token, kind: "error", error });
      },
      finish(exit: FlowExit, error?: unknown): void {
        if (accounting) executions.finish(node, token, exit, exit === "error" ? error : undefined);
        if (observed) events.publish({ node, generation: token, kind: exit, ...(exit === "error" ? { error } : {}) });
      },
    };
  }
}

/**
 * Upstream/downstream edges between runtime nodes, with cycle rejection.
 * Kept local to the core: diagnostics reads it, nothing else writes it.
 */
export class RuntimeGraph {
  // Each reachable node retains its edges. The runtime itself must not own
  // an otherwise unreachable graph, including disconnected cycles of refs.
  private readonly upstream = new WeakKeyMap<Set<RuntimeNode>>();
  private readonly downstream = new WeakMap<RuntimeNode, Set<RuntimeNode>>();

  register(node: RuntimeNode): void {
    if (!this.upstream.has(node)) this.upstream.set(node, new Set());
  }

  has(node: RuntimeNode): boolean { return this.upstream.has(node); }

  /** Replace dependency edges, including removal of stale dynamic dependencies. */
  replace(node: RuntimeNode, sources: Iterable<RuntimeNode>): boolean {
    this.register(node);
    const next = new Set(sources);
    if (next.has(node)) throw new Error("Streamix: self-dependency detected");
    const previous = this.upstream.get(node)!;
    const added = new Set([...next].filter(source => !previous.has(source)));
    if (added.size && this.reachesAny(node, added)) {
      throw new Error("Streamix: cyclic reactive dependency");
    }
    let changed = added.size > 0 || previous.size !== next.size;
    for (const source of previous) {
      if (!next.has(source)) {
        changed = true;
        const users = this.downstream.get(source);
        users?.delete(node);
        if (users?.size === 0) this.downstream.delete(source);
      }
    }
    for (const source of next) {
      if (!previous.has(source)) {
        let users = this.downstream.get(source);
        if (!users) this.downstream.set(source, users = new Set());
        users.add(node);
      }
    }
    this.upstream.set(node, next);
    return changed;
  }

  private reachesAny(start: RuntimeNode, targets: ReadonlySet<RuntimeNode>): boolean {
    const seen = new Set<RuntimeNode>();
    const pending = [start];
    while (pending.length) {
      const node = pending.pop()!;
      if (targets.has(node)) return true;
      if (seen.has(node)) continue;
      seen.add(node);
      for (const dependent of this.downstream.get(node) ?? []) pending.push(dependent);
    }
    return false;
  }

  remove(node: RuntimeNode): void {
    for (const source of this.upstream.get(node) ?? []) {
      const users = this.downstream.get(source);
      users?.delete(node);
      if (users?.size === 0) this.downstream.delete(source);
    }
    for (const dependent of this.downstream.get(node) ?? []) this.upstream.get(dependent)?.delete(node);
    this.upstream.delete(node);
    this.downstream.delete(node);
  }

  hasDependency(node: RuntimeNode, source: RuntimeNode): boolean { return this.upstream.get(node)?.has(source) ?? false; }
  dependencyCount(node: RuntimeNode): number { return this.upstream.get(node)?.size ?? 0; }
  dependentCount(node: RuntimeNode): number { return this.downstream.get(node)?.size ?? 0; }

  dependencies(node: RuntimeNode): ReadonlySet<RuntimeNode> { return new Set(this.upstream.get(node) ?? []); }
  /** Snapshot copy; read-only consumers iterate safely outside invalidation. */
  dependents(node: RuntimeNode): ReadonlySet<RuntimeNode> { return new Set(this.downstream.get(node) ?? []); }

  /** Visit downstream nodes without allocating a snapshot; safe under mid-iteration edge replacement. */
  forEachDependent(node: RuntimeNode, visit: (dependent: RuntimeNode) => void): void {
    const users = this.downstream.get(node);
    if (!users) return;
    for (const dependent of users) visit(dependent);
  }
  nodes(): IterableIterator<RuntimeNode> { return this.upstream.keys(); }
  get size(): number { return this.upstream.size; }
}

/** Shared internally; intentionally absent from public-api.ts. */
export const internalRuntime = new StreamixRuntime(runtimeScheduling);
