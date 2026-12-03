import { mountStreamixInspector } from '@epikodelabs/streamix/introspection';
import { __streamixPipeline, __streamixBeginLifetime, __streamixDebug, __streamixDebugDispose, enableStreamixIntrospection } from '@epikodelabs/streamix/introspection';
import { internalRuntime } from '../../../src/lib/runtime/runtime';
import { idescribe } from '../../../src/tests/env.spec';

idescribe('inspector mount ownership', () => {
  for (const defaultFirst of [true, false]) {
    it(`keeps the explicit host when the default mounts ${defaultFirst ? 'first' : 'last'}`, async () => {
      enableStreamixIntrospection();
      const host = document.createElement('div');
      document.body.appendChild(host);
      let removeDefault: (() => void) | undefined;
      let removeCustom: (() => void) | undefined;
      const selector = '[data-streamix-inspector]';
      const inspector = { mountStreamixInspector };
      try {
        if (defaultFirst) removeDefault = mountStreamixInspector();
        // Deferred qualified calls are a form the entry transform can miss.
        await Promise.resolve();
        removeCustom = inspector.mountStreamixInspector(host);
        if (!defaultFirst) removeDefault = mountStreamixInspector();
        expect(host.querySelectorAll(selector).length).toBe(1);
        expect(document.querySelectorAll(selector).length).toBe(1);
        removeDefault?.();
        expect(host.querySelectorAll(selector).length).toBe(1);
      } finally {
        removeDefault?.();
        removeCustom?.();
        host.remove();
      }
    });
  }
});

idescribe('inspector trace history', () => {
  let host: HTMLDivElement;
  let unmount: () => void;
  let pending: FrameRequestCallback | undefined;
  const metadata = (name: string) => ({ name, kind: 'source' as const, file: 'trace-test.ts', line: 1, column: 1 });
  const flush = () => { const callback = pending; pending = undefined; callback?.(0); };
  const tab = (name: string) => {
    const button = Array.from(host.querySelectorAll('nav button')).find(button => button.textContent === name) as HTMLButtonElement;
    button.click();
  };
  const trace = () => host.querySelector('[data-streamix-trace]') as HTMLDivElement;

  beforeEach(() => {
    enableStreamixIntrospection();
    pending = undefined;
    spyOn(window, 'requestAnimationFrame').and.callFake(callback => { pending = callback; return 1; });
    spyOn(window, 'cancelAnimationFrame').and.stub();
    host = document.createElement('div'); document.body.appendChild(host);
    unmount = mountStreamixInspector(host);
    // The overlay mounts collapsed by default; these specs exercise the panel
    // body, so expand it first (the morph's delayed finish is harmless here).
    (host.querySelector('.sx-collapse') as HTMLButtonElement).click();
    tab('Trace');
  });
  afterEach(() => { unmount(); host.remove(); });

  it('follows the newest trace rows by default and pauses while reading older rows', () => {
    const source = __streamixDebug({}, metadata('scrolling-trace'));
    const emit = () => internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value: 1 });
    try {
      for (let i = 0; i < 100; i++) emit();
      flush();
      const pane = trace();
      expect(pane.scrollHeight).toBeGreaterThan(pane.clientHeight);
      expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBeLessThanOrEqual(2);
      pane.scrollTop = 0;
      pane.dispatchEvent(new Event('scroll'));
      emit(); flush();
      expect(pane.scrollTop).toBe(0);
      pane.scrollTop = pane.scrollHeight;
      pane.dispatchEvent(new Event('scroll'));
      emit(); flush();
      expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBeLessThanOrEqual(2);
      tab('Atoms'); tab('Trace');
      expect(pane.scrollHeight - pane.scrollTop - pane.clientHeight).toBeLessThanOrEqual(2);
    } finally { __streamixDebugDispose(source); }
  });

  it('appends parallel events without replacing, reordering or rewriting printed rows', () => {
    const a = __streamixDebug({}, metadata('trace-a'));
    const b = __streamixDebug({}, metadata('trace-b'));
    const payload = { count: 1 };
    internalRuntime.events.publish({ node: a, generation: 1, kind: 'next', value: payload });
    flush();
    const first = trace().lastElementChild!;
    const printed = first.textContent;
    payload.count = 99;
    __streamixDebug(a, metadata('renamed-a'));
    internalRuntime.events.publish({ node: b, generation: 2, kind: 'next', value: 'parallel-b' });
    internalRuntime.events.publish({ node: a, generation: 1, kind: 'next', value: payload });
    flush();
    expect(first.parentElement).toBe(trace());
    expect(first.textContent).toBe(printed);
    expect(printed).toMatch(/^trace-a \| emission/);
    expect(printed).toContain('emission 1');
    expect(printed).toContain('"count":1');
    expect(first.compareDocumentPosition(trace().lastElementChild!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trace().lastElementChild!.textContent).toContain('"count":99');
    tab('Atoms'); tab('Trace');
    expect(first.parentElement).toBe(trace());
    expect(first.textContent).toBe(printed);
    __streamixDebugDispose(a); __streamixDebugDispose(b);
  });

  it('prints milliseconds on each timed next event without rewriting older rows', () => {
    const source = __streamixDebug({}, metadata('pull-preview'));
    internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value: 0.3, pullMs: 16.25 });
    flush();
    const row = trace().lastElementChild as HTMLDivElement;
    const printed = row.textContent;
    expect(printed).toContain('value: 0.3 | wait: 16.25 ms');
    expect(row.title).toContain('including source waiting');
    internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value: 0.4, pullMs: 15 });
    flush();
    expect(row.textContent).toBe(printed);
    expect(trace().lastElementChild!.textContent).toContain('value: 0.4 | wait: 15.00 ms');
    __streamixDebugDispose(source);
  });

  it('shows a compact lifetime summary with extra metrics only on hover', () => {
    const operator = __streamixDebug({}, { ...metadata('timed-operator'), kind: 'operator' });
    const span = __streamixBeginLifetime(operator)!;
    span.start(); span.output(); span.finish('complete'); flush();
    const row = trace().lastElementChild as HTMLDivElement;
    expect(row.textContent).toMatch(/^timed-operator \| request 1 \| complete \| lifetime: [\d.]+ ms$/);
    expect(row.textContent).not.toContain('outputs');
    expect(row.title).toContain('outputs: 1');
    const printed = row.textContent;
    span.finish('cancel'); flush();
    expect(trace().lastElementChild).toBe(row);
    expect(row.textContent).toBe(printed);
    __streamixDebugDispose(operator);
  });

  it('hides repeated operator stages by default and can reveal the original rows', () => {
    const operator = __streamixDebug({}, { ...metadata('verbose-stage'), kind: 'operator' });
    const source = __streamixDebug({}, metadata('readable-flow'));
    internalRuntime.events.publish({ node: operator, generation: 1, kind: 'next', value: 0.174258181818181828, pullMs: 16.8 });
    const operatorRow = trace().lastElementChild as HTMLDivElement;
    internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value: 0.174258181818181828, pullMs: 16.9 });
    flush();
    const sourceRow = trace().lastElementChild as HTMLDivElement;
    expect(operatorRow.hidden).toBeTrue();
    expect(sourceRow.hidden).toBeFalse();
    expect(sourceRow.textContent).toBe('readable-flow | emission 1 | value: 0.174258 | wait: 16.90 ms');
    expect(sourceRow.title).toContain('0.17425818181818184');
    const printed = operatorRow.textContent;
    const toggle = host.querySelector('[aria-label="Show operator events"]') as HTMLInputElement;
    toggle.checked = true; toggle.dispatchEvent(new Event('change')); flush();
    expect(operatorRow.hidden).toBeFalse();
    expect(operatorRow.textContent).toBe(printed);
    expect(operatorRow.parentElement).toBe(trace());
    toggle.checked = false; toggle.dispatchEvent(new Event('change')); flush();
    expect(operatorRow.hidden).toBeTrue();
    __streamixDebugDispose(operator); __streamixDebugDispose(source);
  });

  it('shows one lifetime per flattening operator and identifies each operator in trace summaries', () => {
    const a = __streamixDebug({ name: 'switchMap' }, { ...metadata('flow.switch'), kind: 'operator', line: 10 });
    const b = __streamixDebug({ name: 'mergeMap' }, { ...metadata('flow.merge'), kind: 'operator', line: 20 });
    const node = {};
    __streamixPipeline(node, [a, b]);
    __streamixDebug(node, { ...metadata('multi-details'), kind: 'flow' });
    __streamixBeginLifetime(a)!.finish('complete');
    __streamixBeginLifetime(b)!.finish('cancel'); flush();
    const traceText = trace().textContent!;
    expect(traceText).toContain('multi-details | switchMap at 10:1 | request 1 | complete | lifetime:');
    expect(traceText).toContain('multi-details | mergeMap at 20:1 | request 1 | cancel | lifetime:');
    tab('Flows');
    const button = Array.from(host.querySelectorAll('[data-streamix-object-id]')).find(row => row.textContent!.includes('multi-details')) as HTMLButtonElement;
    button.click();
    const details = host.querySelector('pre')!.textContent!;
    expect(details).toContain('Inner lifetimes (latest finished per operator):');
    expect(details).toContain('switchMap at 10:1:');
    expect(details).toContain('mergeMap at 20:1:');
    expect(details).not.toContain('Last inner lifetime:');
    __streamixDebugDispose(node); __streamixDebugDispose(a); __streamixDebugDispose(b);
  });

  it('filters existing rows without recreating them and caps history at 1000', () => {
    const source = __streamixDebug({}, metadata('retained-trace'));
    const row = trace().lastElementChild as HTMLDivElement;
    const filter = host.querySelector('input')!;
    filter.value = 'no-match'; filter.dispatchEvent(new Event('input')); flush();
    expect(row.hidden).toBeTrue();
    filter.value = ''; filter.dispatchEvent(new Event('input')); flush();
    expect(row.hidden).toBeFalse();
    expect(row.parentElement).toBe(trace());
    for (let i = 0; i < 1100; i++) internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value: i });
    flush();
    expect(trace().children.length).toBe(1000);
    expect(trace().firstElementChild!.textContent).toContain('value: 100');
    expect(trace().lastElementChild!.textContent).toContain('value: 1099');
    __streamixDebugDispose(source);
  });

  it('collapses consecutive valueless rows but keeps valued history', () => {
    const source = __streamixDebug({}, metadata('coalesced'));
    const emit = (value?: number) => internalRuntime.events.publish({ node: source, generation: 1, kind: 'next', value });
    try {
      for (let i = 0; i < 5; i++) emit();
      emit(42);
      flush();
      // The fresh panel replays the persisted history, so assert on this
      // spec's own rows at the tail.
      const rows = Array.from(trace().children).slice(-2) as HTMLDivElement[];
      expect(rows[0].textContent).toContain('×5');
      expect(rows[1].textContent).toContain('value: 42');
    } finally { __streamixDebugDispose(source); }
  });

  it('carries written values in labeled rows and hides lifecycle rows until enabled', () => {
    const emit = (kind: 'subscription' | 'write', label: string, value?: string) =>
      internalRuntime.events.publish({ kind, node: { bridge: true }, label, ...(value !== undefined ? { value } : {}) });
    try {
      emit('subscription', 'state.accent');
      emit('write', 'state.accent', '"cyan"');
      flush();
      const rows = Array.from(trace().children) as HTMLDivElement[];
      expect(rows.some(row => row.textContent!.includes('write: state.accent | value: "cyan"'))).toBeTrue();
      const subscription = rows.find(row => row.textContent!.includes('subscription: state.accent'))!;
      expect(subscription.hidden).toBeTrue();
      const chip = host.querySelector('input[aria-label="Show subscription lifecycle"]') as HTMLInputElement;
      chip.checked = true; chip.dispatchEvent(new Event('change')); flush();
      expect(subscription.hidden).toBeFalse();
    } finally { /* host teardown in afterEach */ }
  });

  it('replaces the repeat count instead of accumulating intermediate counts', () => {
    for (let index = 0; index < 4; index++) internalRuntime.events.publish({ kind: 'render', node: {}, label: 'repeat-probe' });
    flush();
    const rows = Array.from(trace().children).filter(row => row.textContent!.includes('repeat-probe')) as HTMLDivElement[];
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toBe('render: repeat-probe ×4');
    expect(rows[0].textContent).not.toContain('×2');
  });

  it('keeps the repeat suffix bounded for long runs', () => {
    for (let index = 0; index < 100; index++) internalRuntime.events.publish({ kind: 'render', node: {}, label: 'many-probe' });
    flush();
    const rows = Array.from(trace().children).filter(row => row.textContent!.includes('many-probe')) as HTMLDivElement[];
    expect(rows.length).toBe(1);
    expect(rows[0].textContent).toBe('render: many-probe ×100');
    expect(rows[0].textContent!.split('×').length).toBe(2);
  });

  it('does not coalesce valued or lifecycle rows, or merge repeats into them', () => {
    const emit = (kind: 'change' | 'render' | 'subscription' | 'unsubscribe', label: string, value?: string) =>
      internalRuntime.events.publish({ kind, node: {}, label, ...(value !== undefined ? { value } : {}) });
    emit('change', 'valued-probe', 'one');
    emit('change', 'valued-probe', 'two');
    emit('render', 'valued-probe');
    flush();
    expect(Array.from(trace().children).filter(row => row.textContent!.includes('valued-probe')).length).toBe(3);

    emit('subscription', 'lifecycle-probe');
    emit('subscription', 'lifecycle-probe');
    emit('unsubscribe', 'lifecycle-probe');
    emit('unsubscribe', 'lifecycle-probe');
    flush();
    expect(Array.from(trace().children).filter(row => row.textContent!.includes('lifecycle-probe')).length).toBe(4);
  });
});
