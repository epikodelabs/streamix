import { atom, createSubscription, derived, DONE, fromIterator, scope, transaction, waitForDisposal, type Scope } from '@epikodelabs/streamix';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { effectScope } from 'vue';
import { useScope } from '../lib/useScope';
import { useIterable } from '../lib/useIterable';
import { createStreamixLifetime, StreamixLifetimeProvider, useStreamixSource } from '../../../react/src/lib/runtime';
import { createBindingTable } from '../../../angular/src/lib/binding-table';
import { RendererScheduler } from '../../../angular/src/lib/render-scheduler';

import { finalizeAfterTransaction } from '../../../src/lib/runtime/scheduling';
import { idescribe } from './env.spec';

const nextTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('framework ownership cleanup parity', () => {
  it('awaits child scope and atom teardown through React’s explicit lifetime', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const parent = scope({}, () => {
      scope({}, () => {
        const source = fromIterator<number>({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise(() => {}),
            return: async () => { started.resolve(); await release.promise; return DONE; },
          }),
        });
        source.subscribe();
      });
    });
    const lifetime = createStreamixLifetime();
    lifetime.retain(parent);
    const completion = lifetime.dispose();
    expect(lifetime.dispose()).toBe(completion);
    expect(parent._disposed).toBeTrue();
    let done = false;
    void completion.then(() => { done = true; });
    await started.promise;
    await nextTask();
    expect(done).toBeFalse();
    release.resolve();
    await completion;
    expect(done).toBeTrue();
  });

  it('awaits iterator teardown from Vue’s effect scope', async () => {
    const owner = effectScope();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    owner.run(() => useIterable({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<number>>(() => {}),
        return: async () => { started.resolve(); await release.promise; return DONE; },
      }),
    }, 0));

    owner.stop();
    const completion = waitForDisposal(owner);
    let done = false;
    void completion.then(() => { done = true; });
    await started.promise;
    await nextTask();
    expect(done).toBeFalse();
    release.resolve();
    await completion;
    expect(done).toBeTrue();
  });

  it('Vue releases owned scopes even when setup work throws', () => {
    const owner = effectScope();
    let created!: Scope;
    try {
      expect(() => owner.run(() => {
        created = useScope(() => scope({ count: 1 }));
        throw new Error('abandoned setup');
      })).toThrowError('abandoned setup');
    } finally { owner.stop(); }
    expect(created._disposed).toBeTrue();
  });

  it('Angular releases failed-view subscriptions without disposing external sources', () => {
    const source = atom(1);
    const baseline = source.subscriberCount ?? 0;
    let queued: (() => void) | undefined;
    const scheduler = new RendererScheduler({ schedule(callback) {
      queued = callback;
      return () => { queued = undefined; };
    } });
    const table = createBindingTable(1, scheduler);
    try {
      const write = jasmine.createSpy('write');
      table.bind(0, source, write);
      expect(source.subscriberCount).toBe(baseline + 1);
      source.next(2);
      expect(queued).toBeDefined();
      table.destroy();
      expect(scheduler.pendingCount).toBe(0);
      write.calls.reset();
      queued?.();
      expect(write).not.toHaveBeenCalled();
      expect(source.subscriberCount).toBe(baseline);
      expect(source.disposed).toBeFalse();
    } finally { table.destroy(); source.dispose(); }
  });

  it('Vue releases a removed row bridge subscription exactly once', () => {
    const source = atom(1);
    const baseline = source.subscriberCount ?? 0;
    const row = effectScope();
    let bridge!: { readonly value: number };

    row.run(() => {
      bridge = useIterable(source, 0, 'row.value');
    });

    expect(bridge.value).toBe(1);
    expect(source.subscriberCount).toBe(baseline + 1);

    source.next(2);
    expect(bridge.value).toBe(2);

    // Stopping the row's effect scope — what Vue does when a list row
    // unmounts — releases the bridge subscription exactly once. Later
    // emissions reach nothing and must not re-subscribe.
    row.stop();
    expect(source.subscriberCount).toBe(baseline);

    source.next(3);
    expect(source.subscriberCount).toBe(baseline);
  });
});

idescribe('framework ownership cleanup parity (browser)', () => {
  it('publishes the final transaction state across Angular, React, and Vue', async () => {
    const left = atom(0);
    const right = atom(0);
    const sum = derived(() => left.value + right.value);
    const values: number[] = [];
    const stop = sum.subscribe(value => { values.push(value); });
    const scheduler = new RendererScheduler({ schedule: () => () => {} });
    const table = createBindingTable(1, scheduler);
    const vueOwner = effectScope();
    const vue = vueOwner.run(() => useIterable(sum, -1))!;
    const angular = jasmine.createSpy('Angular binding');
    table.bind(0, sum, angular);
    const host = document.createElement('div');
    const root = createRoot(host);
    function Row() { return createElement('span', null, useStreamixSource(sum)); }
    try {
      await act(async () => { root.render(createElement(Row)); });
      expect(host.textContent).toBe('0');
      angular.calls.reset();

      await act(async () => {
        transaction(() => {
          finalizeAfterTransaction(() => transaction(() => { left.set(1); }));
          finalizeAfterTransaction(() => { right.set(2); });
        });
      });
      scheduler.flushNow();
      expect(values).toEqual([0, 3]);
      expect(angular).toHaveBeenCalledOnceWith(3);
      expect(vue.value).toBe(3);
      expect(host.textContent).toBe('3');
    } finally {
      await act(async () => { root.unmount(); });
      vueOwner.stop();
      await table.destroy();
      await stop();
      await Promise.all([sum.dispose(), left.dispose(), right.dispose()]);
    }
  });

  it('awaits the final external subscription cleanup through the React provider', async () => {
    const source = atom(1);
    const lifetime = createStreamixLifetime();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const subscribe = source.subscribe.bind(source);
    spyOn(source, 'subscribe').and.callFake(callback => {
      const stop = subscribe(callback);
      return createSubscription(async () => {
        await stop();
        started.resolve();
        await release.promise;
      });
    });
    function Row() { useStreamixSource(source); return null; }
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(StreamixLifetimeProvider, { lifetime }, createElement(Row)));
    });
    await act(async () => { root.unmount(); });
    const completion = lifetime.dispose();
    let done = false;
    void completion.then(() => { done = true; });
    await started.promise;
    await nextTask();
    expect(done).toBeFalse();
    expect(source.disposed).toBeFalse();
    release.resolve();
    await completion;
    expect(done).toBeTrue();
    await source.dispose();
  });

  it('React releases a removed row source subscription exactly once', async () => {
    const source = atom(1);
    const baseline = source.subscriberCount ?? 0;
    let rendered: number | undefined;

    function Row() {
      rendered = useStreamixSource(source, 'row.value');
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const rowRoot = createRoot(host);
    try {
      await act(async () => { rowRoot.render(createElement(Row)); });

      expect(rendered).toBe(1);
      expect(source.subscriberCount).toBe(baseline + 1);

      await act(async () => { rowRoot.unmount(); });
      // The unsubscribe is deferred one task to batch StrictMode cycles.
      await nextTask();

      expect(source.subscriberCount).toBe(baseline);

      // Emissions after unmount reach no component and must not re-subscribe.
      source.next(2);
      await nextTask();
      expect(rendered).toBe(1);
      expect(source.subscriberCount).toBe(baseline);
    } finally {
      host.remove();
      source.dispose();
    }
  });
});
