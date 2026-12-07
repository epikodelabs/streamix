import { atom, derived, flow } from '../../../src/lib/atoms/atom';
import { method, scope } from '../../../src/lib/atoms/scope';
import { pipe } from '../../../src/lib/atoms/pipe';
import { map } from '../../../src/lib/operators/map';
import { internalRuntime } from '../../../src/lib/runtime/runtime';
import { __streamixDebug, __streamixDebugDispose, __streamixSubscribe, enableStreamixIntrospection, streamixInspector, streamixPreview,
  type StreamixSourceMetadata } from '@epikodelabs/streamix/introspection';

const metadata = (name: string, kind: StreamixSourceMetadata['kind'] = 'atom'): StreamixSourceMetadata =>
  ({ name, kind, file: 'src/store.ts', line: 12, column: 3 });

// Created before enableStreamixIntrospection() installs its observer.
const preArmNode = atom(987654321);

describe('debug runtime introspection', () => {
  beforeAll(() => enableStreamixIntrospection());
  it('does not discover nodes that were disposed before the first inspection', async () => {
    if (typeof window === 'undefined') return;
    const disposed = atom(1);
    Object.defineProperty(disposed, 'name', { value: 'disposed-before-discovery' });
    await disposed.dispose();
    expect(streamixInspector.inspect({ name: 'disposed-before-discovery' })).toEqual([]);
  });

  it('keeps optional subscription wrappers null-safe', () => {
    expect(__streamixSubscribe(undefined as { subscribe?: () => void } | undefined, metadata('missing'))).toBeUndefined();
    expect(__streamixSubscribe({ subscribe: undefined as (() => void) | undefined }, metadata('missing-method'))).toBeUndefined();
  });
  it('backfills pre-arm nodes without duplicate register announcements', () => {
    const before = streamixInspector.trace().filter(event => event.kind === 'register').length;
    __streamixDebug(preArmNode, metadata('pre-armed'));
    const after = streamixInspector.trace().filter(event => event.kind === 'register').length;
    expect(after).toBe(before);
    expect(streamixInspector.inspect({ name: 'pre-armed' }).length).toBe(1);
  });
  it('discovers uncompiled writable and derived nodes without executing formulas', () => {
    let evaluations = 0;
    const before = new Set(streamixInspector.inspect().map(row => row.id));
    const input = atom(3);
    const computation = derived(() => { evaluations++; return input.value * 2; });
    const source = __streamixDebug(atom(0), metadata('introspection-source-change', 'source'));
    try {
      const rows = streamixInspector.inspect().filter(row => !before.has(row.id));
      expect(rows.some(row => row.kind === 'atom')).toBeTrue();
      expect(rows.some(row => row.kind === 'derived')).toBeTrue();
      expect(evaluations).toBe(0);
      const sourceId = streamixInspector.inspect({ name: 'introspection-source-change' })[0].id;
      source.next(1);
      expect(streamixInspector.trace().some(event => event.id === sourceId && event.kind === 'change')).toBeFalse();
      input.set(4);
      const changed = streamixInspector.trace().filter(event => event.kind === 'change' && event.value === '4');
      expect(changed.length).toBeGreaterThan(0);
      expect(evaluations).toBe(0);
    } finally { input.dispose(); computation.dispose(); source.dispose(); }
  });
  it('reports scope membership via a diagnostics reader without running getters', () => {
    const model = scope({ count: 1, label: (self: any) => String(self.count) });
    try {
      const snapshot = internalRuntime.diagnostics.scopeState(model);
      expect(snapshot?.disposed).toBeFalse();
      expect(snapshot?.members.some(member => member.name === 'count')).toBeTrue();
      expect(snapshot?.members.some(member => member.name === 'label')).toBeTrue();
    } finally { model.dispose(); }
    expect(internalRuntime.diagnostics.scopeState(model)?.disposed).toBeTrue();
  });

  it('discovers uninstrumented flows and nested pipes without starting producers', () => {
    let starts = 0;
    const source = flow(async function* () { starts++; yield 1; });
    const first = pipe(source, map((value: number) => value + 1));
    const second = pipe(first, map((value: number) => value * 2));
    try {
      const rows = streamixInspector.inspect();
      const pipes = rows.filter(row => row.pipeline);
      expect(pipes.length).toBeGreaterThanOrEqual(2);
      expect(rows.filter(row => row.kind === 'flow').length).toBeGreaterThanOrEqual(3);
      expect(starts).toBe(0);
      // Compiler metadata refines the automatically discovered identity.
      __streamixDebug(first, metadata('discovered-pipe', 'flow'));
      const named = streamixInspector.inspect({ name: 'discovered-pipe' });
      expect(named.length).toBe(1);
      expect(named[0].pipeline).toBeTrue();
      expect(named[0].pipedSource).toBeFalse();
      expect(named[0].composition.length).toBeGreaterThan(0);
      expect(rows.find(row => row.id === named[0].composition[0])?.pipedSource).toBeTrue();
      first.dispose();
      const upstream = streamixInspector.inspect().find(row => row.id === named[0].composition[0]);
      expect(upstream?.pipedSource).toBeFalse();
    } finally { second.dispose(); first.dispose(); source.dispose(); }
    expect(streamixInspector.inspect({ name: 'discovered-pipe' }).length).toBe(0);
  });
  it('prunes dead weak entries incrementally while events are published', () => {
    const value = __streamixDebug(atom(1), metadata('pruned-entry'));
    const id = streamixInspector.inspect({ name: 'pruned-entry' })[0].id;
    const deref = WeakRef.prototype.deref;
    let visited = false;
    const read = spyOn(WeakRef.prototype, 'deref').and.callFake(function(this: WeakRef<object>) {
      const target = deref.call(this);
      if (target === value) { visited = true; return undefined; }
      return target;
    });
    const trigger = __streamixDebug(atom(0), metadata('pruning-trigger'));
    try {
      // The incremental sweep runs per appended event; drive it with real
      // runtime events for the trigger rather than re-debug refreshes, which
      // deliberately emit nothing.
      for (let i = 0; i < 2048 && !visited; i++) {
        internalRuntime.events.publish({ node: trigger, generation: 1, kind: 'next', value: i });
      }
      expect(visited).toBeTrue();
      read.and.callThrough();
      expect(streamixInspector.details(id)).toBeUndefined();
    } finally { read.and.callThrough(); value.dispose(); trigger.dispose(); }
  });
  it('preserves identity and distinguishes instances from one creation site', () => {
    const a = atom(1), b = atom(2);
    try {
      expect(__streamixDebug(a, metadata('same'))).toBe(a);
      __streamixDebug(b, metadata('same'));
      const rows = streamixInspector.inspect({ name: 'same' });
      expect(rows.length).toBe(2);
      expect(rows[0].id).not.toBe(rows[1].id);
      expect(rows[0].source.line).toBe(12);
    } finally { a.dispose(); b.dispose(); }
    expect(streamixInspector.inspect({ name: 'same' }).length).toBe(0);
  });
  it('announces a debugged object once; later calls refresh metadata silently', () => {
    const value = atom(1);
    try {
      __streamixDebug(value, metadata('rename-me'));
      const id = streamixInspector.inspect({ name: 'rename-me' })[0].id;
      // Compiler enrichment and pipeline wiring re-debug the same object;
      // those refreshes must not re-announce it in the trace.
      __streamixDebug(value, metadata('renamed'));
      const registers = streamixInspector.trace().filter(event => event.kind === 'register' && event.id === id);
      expect(registers.length).toBe(1);
      expect(registers[0].name).toBe('rename-me');
      expect(streamixInspector.inspect({ name: 'renamed' })[0].id).toBe(id);
    } finally { value.dispose(); }
  });
  it('never evaluates a derived formula or starts an idle producer', () => {
    let evaluations = 0, starts = 0;
    const value = __streamixDebug(derived(() => { evaluations++; return 7; }), metadata('lazy', 'derived'));
    const failing = __streamixDebug(atom(0), metadata('introspection-cached-error-regression'));
    failing.fail(new Error('cached atom failure'));
    const producerName = 'introspection-idle-producer-regression-check';
    const producer = __streamixDebug(flow(async function* () { starts++; yield 1; }), metadata(producerName, 'flow'));
    try {
      expect(streamixInspector.inspect({ name: 'lazy' })[0].value).toBe('unevaluated');
      expect(streamixInspector.inspect({ name: 'introspection-cached-error-regression' })[0].error).toBe('cached atom failure');
      expect(internalRuntime.diagnostics.flowState(producer)?.started).toBeFalse();
      const idleRows = streamixInspector.inspect({ name: producerName });
      expect(idleRows.length).toBe(1);
      expect(idleRows[0].kind).toBe('flow');
      expect(idleRows[0].state).toBe('idle');
      expect(evaluations).toBe(0);
      expect(starts).toBe(0);
      expect(value.value).toBe(7);
      expect(streamixInspector.inspect({ name: 'lazy' })[0].value).toBe('7');
    } finally { value.dispose(); failing.dispose(); producer.dispose(); }
  });
  it('labels scope members and relates them to their owner without snapshot reads', () => {
    const model = __streamixDebug(scope({ count: 0, doubled: (self: any) => self.count * 2, action: method(() => {}) }), {
      ...metadata('model', 'scope'), members: { count: { ...metadata('model.count'), line: 13 }, doubled: metadata('model.doubled', 'derived') },
    });
    const fallback = __streamixDebug({ type: 'scope' }, {
      ...metadata('introspection-fallback-scope', 'scope'), members: { missing: metadata('introspection-fallback-scope.missing') },
    });
    try {
      const owner = streamixInspector.inspect({ kind: 'scope', name: 'model' })[0];
      const count = streamixInspector.inspect({ name: 'model.count' })[0];
      // The pill counts every listed member, including the scope's internal
      // loading/dirty atoms — the same set the members list shows.
      expect(owner.state).toBe('live · 5 members');
      expect(count.owner).toBe(owner.id);
      expect(count.source.line).toBe(13);
      expect(streamixInspector.inspect({ name: 'introspection-fallback-scope' })[0].members[0].state).toBe('unevaluated');
      model.count = 3;
      expect(streamixInspector.details(count.id)?.value).toBe('3');
      expect(owner.members.some(member => member.name === 'doubled')).toBe(true);
      expect(owner.members.some(member => member.name === 'action' && member.state === 'method')).toBe(true);
    } finally { model.dispose(); __streamixDebugDispose(fallback); }
    expect(streamixInspector.inspect({ name: 'model' }).length).toBe(0);
  });
  it('retains completed pipeline state until disposal and bounds terminal history', async () => {
    const op = __streamixDebug(map((v: number) => v * 2), metadata('double', 'operator'));
    const values = __streamixDebug(pipe([1, 2], op), metadata('numbers', 'flow'));
    const record = streamixInspector.inspect({ name: 'numbers' })[0];
    try {
      expect(record.composition.length).toBe(1);
      const seen: number[] = [];
      for await (const value of values) seen.push(value);
      expect(seen).toEqual([2, 4]);
      // Producer completion keeps the flow and its last value; explicit
      // disposal is what removes the row.
      expect(values.disposed).toBeFalse();
      expect(values.value).toBe(4);
      expect(streamixInspector.details(record.id)).toEqual(jasmine.objectContaining({ state: 'complete', value: '4' }));
      expect(streamixInspector.trace().some(e => e.id === record.id && e.kind === 'complete')).toBe(true);
      values.dispose();
      expect(streamixInspector.details(record.id)).toBeUndefined();

      const counter = __streamixDebug(atom(0), metadata('counter'));
      try {
        for (let i = 1; i <= 1100; i++) counter.set(i);
        const trace = streamixInspector.trace();
        expect(trace.length).toBe(1000);
        // The ring keeps the newest events in chronological order.
        const changes = trace.filter(event => event.name === 'counter' && event.kind === 'change');
        expect(changes.length).toBe(1000);
        expect(changes[0].emission).toBe(101);
        expect(changes[changes.length - 1].emission).toBe(1100);
        // A snapshot is frozen; later events replace only future snapshots.
        const later = __streamixDebug(atom(0), metadata('counter-later'));
        try {
          for (let i = 1; i <= 3; i++) later.set(i);
          expect(trace.length).toBe(1000);
          const newest = streamixInspector.trace();
          expect(newest.length).toBe(1000);
          expect(newest[newest.length - 1].name).toBe('counter-later');
          expect(trace[trace.length - 1].name).toBe('counter');
        } finally { later.dispose(); }
      } finally { counter.dispose(); }
    } finally {
      values.dispose();
    }
  });
  it('preserves subscription identity and receiver and links component fields to their target', async () => {
    const source = __streamixDebug(atom(1), metadata('App.value'));
    const original = source.subscribe;
    let actual: ReturnType<typeof source.subscribe> | undefined;
    let lookups = 0;
    Object.defineProperty(source, 'subscribe', { configurable: true, get() {
      lookups++;
      return function(this: typeof source, ...args: Parameters<typeof source.subscribe>) {
        expect(this).toBe(source);
        actual = original.apply(this, args);
        return actual;
      };
    } });
    const control = source.subscribe(() => {});
    const baselineLookups = lookups;
    await control();
    lookups = 0;
    const values: number[] = [];
    const subscribe = __streamixSubscribe(source, { ...metadata('App.viewport', 'subscription'), ownerClass: 'App', field: 'viewport', enclosing: 'App.start' });
    const stop = subscribe(value => { values.push(value); });
    try {
      expect(lookups).toBe(baselineLookups);
      expect(stop).toBe(actual);
      const handle = streamixInspector.inspect({ name: 'App.viewport' })[0];
      const target = streamixInspector.inspect({ name: 'App.value' })[0];
      expect(handle.kind).toBe('subscription');
      expect(handle.source.ownerClass).toBe('App');
      expect(handle.target).toBe(target.id);
      expect(target.consumers).toContain(handle.id);
      source.set(2);
      expect(values).toEqual([1, 2]);
      await stop();
      expect(streamixInspector.details(handle.id)).toBeUndefined();
      expect(streamixInspector.details(target.id)?.consumers).not.toContain(handle.id);
    } finally { await stop(); source.dispose(); }
  });
  it('summarizes circular payloads without invoking getters and isolates observers', () => {
    let getterCalls = 0;
    const payload: any = { get value() { getterCalls++; return 1; } }; payload.self = payload;
    expect(streamixPreview(payload)).toContain('[circular]');
    expect(getterCalls).toBe(0);
    const stop = streamixInspector.observe(() => { throw new Error('observer'); });
    const node = __streamixDebug(atom(1), metadata('observed'));
    try { expect(() => node.set(2)).not.toThrow(); }
    finally { stop(); node.dispose(); }
  });
  it('preserves shapes and marks truncation in previews', () => {
    // Arrays stay arrays instead of turning into {"0":…} objects.
    expect(streamixPreview([1, 2, 3])).toBe('[1,2,3]');
    // Special values and built-ins are recognizable, never {} or null.
    expect(streamixPreview(new Date('2024-01-02T03:04:05.000Z'))).toBe('[Date 2024-01-02T03:04:05.000Z]');
    expect(streamixPreview(new Map([['a', 1], ['b', 2]]))).toBe('[Map size=2]');
    expect(streamixPreview(new Set([1, 2, 3]))).toBe('[Set size=3]');
    expect(streamixPreview(NaN)).toBe('[NaN]');
    expect(streamixPreview(Infinity)).toBe('[Infinity]');
    expect(streamixPreview(10n)).toBe('[bigint 10]');
    // Undefined values and summarized depth stay visible and labelled.
    expect(streamixPreview({ skipped: undefined, kept: 1 })).toBe('{"skipped":"[undefined]","kept":1}');
    expect(streamixPreview({ deep: { nested: { value: 1 } } })).toContain('"nested":"[Object]"');
    // Omitted entries and length caps carry an explicit marker.
    const array = streamixPreview(Array.from({ length: 20 }, (_, index) => index));
    expect(array).toContain('[+8 more]');
    const object = streamixPreview(Object.fromEntries(Array.from({ length: 20 }, (_, index) => ['k' + index, index])));
    expect(object).toContain('"…":"[+8 more]"');
    const bounded = streamixPreview(Array.from({ length: 20 }, () => 'abcdefghijklmnopqrstuvwxyz'.repeat(2)));
    expect(bounded.length).toBe(240);
    expect(bounded.endsWith('…')).toBeTrue();
    expect(streamixPreview('x'.repeat(500))).toBe('x'.repeat(239) + '…');
  });
  it('counts callback-free flow subscriptions and keeps the producer alive until the last handle closes', async () => {
    const source = atom(1);
    const node = __streamixDebug(flow(source), metadata('callback-free-flow', 'flow'));
    const id = streamixInspector.inspect({ name: 'callback-free-flow' })[0].id;
    const keepAlive = node.subscribe();
    const callback = node.subscribe(() => {});
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(node.subscriberCount).toBe(2);
      expect(streamixInspector.details(id)?.subscribers).toBe(2);
      expect(node.disposed).toBeFalse();
      await callback();
      expect(node.subscriberCount).toBe(1);
      expect(streamixInspector.details(id)?.subscribers).toBe(1);
      expect(node.disposed).toBeFalse();
      await keepAlive();
      expect(node.subscriberCount).toBe(0);
      expect(node.disposed).toBeTrue();
      expect(streamixInspector.details(id)).toBeUndefined();
    } finally { await keepAlive(); await callback(); node.dispose(); source.dispose(); }
  });
  it('keeps the flow subscriber count at zero after explicit disposal and repeated unsubscribe', async () => {
    const source = atom(1);
    const node = flow(source);
    const first = node.subscribe(), second = node.subscribe();
    try {
      node.dispose();
      await first(); await second(); await first();
      expect(node.subscriberCount).toBe(0);
    } finally { node.dispose(); source.dispose(); }
  });
  it('reports recoverable failures and releases their live records on unsubscribe', async () => {
    const node = __streamixDebug(flow(async function* () { yield 1; throw new Error('offline'); }), metadata('failed', 'flow'));
    node.onError(() => {});
    const stop = node.subscribe(() => {});
    try {
      for (let i = 0; i < 20 && streamixInspector.inspect({ name: 'failed' })[0]?.state !== 'error'; i++)
        await new Promise(resolve => setTimeout(resolve, 0));
      const record = streamixInspector.inspect({ name: 'failed' })[0];
      expect(record.state).toBe('error');
      expect(record.error).toBe('offline');
      expect(record.value).toBe('1');
      expect(streamixInspector.trace().some(event => event.id === record.id && event.error === 'offline')).toBe(true);
    } finally { await stop(); }
    // The recoverable failure stays observable without consumers; an explicit
    // dispose releases the live record.
    expect(streamixInspector.inspect({ name: 'failed' }).length).toBe(1);
    await node.dispose();
    expect(streamixInspector.inspect({ name: 'failed' }).length).toBe(0);
  });
});
