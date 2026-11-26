import { atom, derived, flow } from '@epikodelabs/streamix';
import { createSSRApp, h, nextTick } from 'vue';
import { useIterable } from '../lib/useIterable';
import { read } from '../lib/atoms';
import { hydrateAtomPayload, parseAtomSnapshot, serializeAtomSnapshot } from '../lib/ssr-snapshot';
import { idescribe } from './env.spec';

function createTrackedApp(setup: () => () => unknown) {
  const handled: unknown[] = [];
  const app = createSSRApp({ setup });
  app.config.errorHandler = (error: unknown) => { handled.push(error); };
  const host = document.createElement('div');
  document.body.appendChild(host);
  app.mount(host);
  return { app, host, handled };
}

idescribe('Vue error delivery', () => {
  for (const withDerived of [false, true]) {
    it(`reports and recovers from a failed ${withDerived ? 'derived read' : 'direct read'}`, async () => {
      const source = atom('ok');
      const input = withDerived ? derived(() => source.value) : source;
      const { app, host, handled } = createTrackedApp(() => {
        const value = useIterable(input);
        return () => h('output', (value.value ?? 'pending') as never);
      });
      expect(host.textContent).toBe('ok');

      source.fail(new Error('boom'));
      await nextTick();
      // The failure reached the framework error handler instead of the stale
      // value being served.
      expect(handled.length).toBe(1);
      expect((handled[0] as Error).message).toBe('boom');
      // Vue keeps the component mounted: the next successful emission recovers
      // the same view in place.
      source.next('fixed');
      await nextTick();
      expect(host.textContent).toBe('fixed');
      expect(handled.length).toBe(1);
      app.unmount();
      if (withDerived) input.dispose();
      source.dispose();
      host.remove();
    });
  }

  it('delivers a terminal failure that happened before mount', () => {
    const source = atom('stale');
    source.fail(new Error('terminal boom'), { terminate: true });

    const { app, host, handled } = createTrackedApp(() => {
      const value = useIterable(source);
      return () => h('output', (value.value ?? 'fallback') as never);
    });

    // Disposal cleared the onError handlers before the bridge attached; the
    // retained error must still reach the framework instead of the fallback.
    expect(handled.length).toBe(1);
    expect((handled[0] as Error).message).toBe('terminal boom');
    app.unmount();
    host.remove();
  });

  it('keeps a completed flow readable without delivering a failure', async () => {
    let release!: () => void;
    const finished = new Promise<void>(resolve => release = resolve);
    const source = flow(async function* () { yield 'only'; await finished; });
    const { app, host, handled } = createTrackedApp(() => {
      const value = useIterable(source);
      return () => h('output', (value.value ?? 'empty') as never);
    });
    // Flows activate on subscribe: the first emission lands asynchronously.
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    expect(host.textContent).toBe('only');
    // Let the flow complete and dispose its backing atom.
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    expect(host.textContent).toBe('only');
    expect(handled).toEqual([]);
    app.unmount();
    source.dispose();
    host.remove();
  });

  it('throws failed reads from read() while pending reads stay undefined', () => {
    const pending = atom<string>();
    expect(read(pending)).toBeUndefined();
    const source = atom('value');
    source.fail(new Error('boom'));
    expect(() => read(source)).toThrowError('boom');
    pending.dispose();
    source.dispose();
  });

  it('omits pending and failed sources from SSR snapshots and hydrates the rest', () => {
    const good = atom('kept');
    const pending = atom<string>();
    const failed = atom('stale');
    failed.fail(new Error('boom'));
    const payload = parseAtomSnapshot(serializeAtomSnapshot({ good, pending, failed }));
    expect(Object.keys(payload.atoms)).toEqual(['good']);

    const clientGood = atom('server default');
    const clientPending = atom<string>();
    hydrateAtomPayload({ good: clientGood, pending: clientPending }, payload);
    expect(clientGood.value).toBe('kept');
    // The omitted target simply stays uninitialized; it is not partially hydrated.
    expect(clientPending.hasValue).toBeFalse();
    expect(clientPending.safeValue).toBeUndefined();
    good.dispose();
    pending.dispose();
    failed.dispose();
    clientGood.dispose();
    clientPending.dispose();
  });
});
