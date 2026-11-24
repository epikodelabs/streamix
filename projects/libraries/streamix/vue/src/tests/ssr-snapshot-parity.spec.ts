import { atom, flow } from '@epikodelabs/streamix';
import * as react from '../../../react/src/lib/runtime';
import * as vue from '../lib/ssr-snapshot';

describe('React and Vue SSR snapshot parity', () => {
  for (const [framework, adapter] of Object.entries({ react, vue })) {
    it(`omits a terminated failed source from the ${framework} snapshot`, async () => {
      const failed = atom(1, { terminateOnError: true });
      const live = atom(2);
      try {
        failed.fail(new Error('failed source'));
        expect(failed.disposed).toBeTrue();
        expect(adapter.createAtomSnapshot({ failed, live })).toEqual({ live: 2 });
      } finally {
        await failed.dispose();
        await live.dispose();
      }
    });

    it(`rejects enumerable symbol keys in ${framework}`, async () => {
      const key = Symbol('hidden by JSON');
      const source = atom({ nested: { [key]: 1 } });
      try {
        expect(() => adapter.serializeAtomSnapshot({ source }))
          .toThrowError(/source\.nested.*symbol key/);
      } finally {
        await source.dispose();
      }
    });

    it(`captures a __proto__ atom name as an own data property in ${framework}`, async () => {
      const source = atom(1);
      try {
        const snapshot = adapter.createAtomSnapshot({ ['__proto__']: source });
        expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
        expect(Object.prototype.hasOwnProperty.call(snapshot, '__proto__')).toBeTrue();
        expect(Object.getOwnPropertyDescriptor(snapshot, '__proto__')?.value).toBe(1);
      } finally {
        await source.dispose();
      }
    });

    it(`validates snapshot keys before writing in ${framework}`, async () => {
      const known = atom(0);
      try {
        expect(() => adapter.hydrateAtomSnapshot({ known }, { known: 1, unknown: 2 }))
          .toThrowError('Unknown atom snapshot key: unknown');
        expect(known.value).toBe(0);
      } finally {
        await known.dispose();
      }
    });

    it(`rejects lossy signed zero but preserves positive zero and legacy payloads in ${framework}`, async () => {
      const signed = atom(-0);
      const nested = atom({ values: [-0] });
      const zero = atom(0);
      try {
        expect(() => adapter.serializeAtomSnapshot({ signed })).toThrowError(/signed.*negative zero/);
        expect(() => adapter.serializeAtomSnapshot({ nested })).toThrowError(/nested.*negative zero/);
        const parsed = adapter.parseAtomSnapshot(adapter.serializeAtomSnapshot({ zero }));
        expect(Object.is(parsed.atoms['zero'], 0)).toBeTrue();
        expect(adapter.parseAtomSnapshot('{"version":1,"atoms":{"zero":0}}')).toEqual({
          version: 1, atoms: { zero: 0 },
        });
      } finally {
        await Promise.all([signed.dispose(), nested.dispose(), zero.dispose()]);
      }
    });

    it(`round-trips final emissions of completed and disposed flows in ${framework}`, async () => {
      const status = flow(async function* () { yield 'loading'; yield 'done'; });
      const explicit = flow<undefined>(async function* () { yield undefined; });
      const empty = flow<never>(async function* () {});
      const failed = atom('stale');
      const targetStatus = atom<string>();
      const targetExplicit = atom<undefined>();
      const sources = { status, explicit, empty, failed };

      const collect = async (source: AsyncIterable<unknown>) => {
        for await (const _ of source) { /* Wait for completion. */ }
      };
      try {
        await Promise.all([collect(status), collect(explicit), collect(empty)]);
        failed.fail(new Error('failed'));
        expect(adapter.createAtomSnapshot(sources)).toEqual({ status: 'done', explicit: undefined });

        for (const source of Object.values(sources)) source.dispose();
        expect(Object.values(sources).every(source => source.disposed)).toBeTrue();
        const script = adapter.renderAtomSnapshotScript(sources);
        expect(script).toContain('<script id="__streamix_snapshot" type="application/json">');
        const payload = adapter.parseAtomSnapshot(script.slice(script.indexOf('>') + 1, script.lastIndexOf('</script>')));
        expect(Object.keys(payload.atoms)).toEqual(['status', 'explicit']);
        adapter.hydrateAtomPayload({ status: targetStatus, explicit: targetExplicit }, payload);
        expect(targetStatus.value).toBe('done');
        expect(targetExplicit.value).toBeUndefined();
      } finally {
        for (const source of Object.values(sources)) source.dispose();
        targetStatus.dispose();
        targetExplicit.dispose();
      }
    });
  }
});
