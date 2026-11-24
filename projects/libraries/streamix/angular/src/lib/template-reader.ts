import { ApplicationRef, DestroyRef, inject, signal } from '@angular/core';
import { ɵcreateDisposer, ɵDisposalQueue, ɵtrackDisposal, type DependencySource, type Subscription } from '@epikodelabs/streamix';
import type { SxSourceReferenceMap } from './source-reference';
import { combineSubscriptions, subscribeSourceError, ɵsxViewSource } from './view-value';

interface SxTemplateReader {
  <T>(slot: number, source: DependencySource<T> | undefined): T;
  trackCollection<T>(collection: T): T;
}

/** @internal Bridges generated reads in Angular-owned bindings into Angular change detection. */
export function ɵinstallSxTemplateReader(
  context: object,
  references: SxSourceReferenceMap,
  fields: readonly string[],
): SxTemplateReader {
  const destroyRef = inject(DestroyRef);
  const app = inject(ApplicationRef, { optional: true });
  const version = signal(0);
  const entries = new Map<number, { source: DependencySource<unknown>; stop: Subscription }>();
  const disposals = new ɵDisposalQueue();
  let destroyed = false;
  const invalidate = () => {
    if (!destroyed) version.update(current => current + 1);
  };
  const identities = fields.map(field => references[field].subscribe(invalidate));

  const dispose = ɵcreateDisposer(queue => {
    destroyed = true;
    for (const { stop } of entries.values()) queue.run(stop);
    entries.clear();
    for (const stop of identities) queue.run(stop);
  }, disposals);
  destroyRef.onDestroy(() => {
    const completion = dispose();
    ɵtrackDisposal(context, completion);
    if (app) ɵtrackDisposal(app, completion);
    void completion.catch(error => console.error('[streamix] Angular template read teardown failed:', error));
  });

  const read = <T>(slot: number, source: DependencySource<T> | undefined): T => {
    version();
    const previous = entries.get(slot);
    if (!destroyed && previous?.source !== source) {
      entries.delete(slot);
      if (previous) disposals.run(previous.stop);
      if (source) {
        // A synchronous replay belongs to the read Angular is already making.
        let subscribing = true;
        const changed = () => { if (!subscribing && entries.get(slot)?.source === source) invalidate(); };
        const values = source.subscribe(changed);
        try {
          const errors = subscribeSourceError(source, changed, changed);
          entries.set(slot, { source, stop: combineSubscriptions(values, errors) });
        } catch (error) {
          disposals.run(values);
          throw error;
        } finally {
          subscribing = false;
        }
      }
    }
    return source ? ɵsxViewSource.read(source) : undefined as T;
  };
  return Object.assign(read, {
    trackCollection<T>(collection: T): T {
      version();
      return collection;
    },
  });
}
