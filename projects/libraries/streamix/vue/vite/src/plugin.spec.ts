import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { sxVue } from './plugin';

describe('Streamix Vue Vite plugin', () => {
  it('reports malformed tsconfigs before compiling authored modules', async () => {
    const root = await mkdtemp(join(tmpdir(), 'streamix-vue-bad-config-'));
    try {
      await writeFile(join(root, 'tsconfig.json'), '{"compilerOptions":{"module":"bogus"}}');
      const transform = transformOf(sxVue({ introspection: true }));
      const source = "import { atom } from '@epikodelabs/streamix'; export const count = atom(0);";
      expect(() => transform.call(context(), source, join(root, 'store.ts')))
        .toThrowError(/tsconfig\.json:[\s\S]*--module/);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  it('transforms authored SFCs before Vue handles them', () => {
    const plugin = sxVue();
    const transformed = transformOf(plugin).call(
      context(),
      `
        <script setup lang="ts">
        import { atom } from '@epikodelabs/streamix';
        const count = atom(0);
        </script>
        <template><button @click="count++">{{ count }}</button></template>
      `,
      '/workspace/src/Counter.vue',
    ) as { code: string; map: { version: number; mappings: string; sourcesContent: string[] } };

    expect(transformed.map.version).toBe(3);
    expect(transformed.map.mappings.length).toBeGreaterThan(0);
    expect(transformed.map.sourcesContent[0]).toContain('const count = atom(0)');
    expect(transformed.code).toContain('const count = atom(0);');
    expect(transformed.code).toContain("useWritable(count, 'count')");
    expect(transformed.code).toContain('@epikodelabs/streamix/vue');
  });

  it('skips irrelevant files and honors the include filter', () => {
    const plugin = sxVue({ include: id => id.endsWith('Included.vue') });
    const transform = transformOf(plugin);

    expect(transform.call(context(), '<template />', '/workspace/src/Plain.vue')).toBeNull();
    expect(transform.call(context(), '<template />', '/workspace/node_modules/lib/Item.vue')).toBeNull();
    expect(transform.call(context(), '<template />', '/workspace/src/Skipped.vue')).toBeNull();
  });

  it('recognizes script setup regardless of attribute order', () => {
    const transformed = transformOf(sxVue()).call(
      context(),
      `<script lang="ts" setup>import { atom } from '@epikodelabs/streamix'; const count = atom(0);</script><template>{{ count }}</template>`,
      '/workspace/src/Counter.vue',
    ) as { code: string };

    expect(transformed.code).toContain("useWritable(count, 'count')");
  });

  it('recognizes script setup when an earlier attribute value contains >', () => {
    const transformed = transformOf(sxVue()).call(
      context(),
      `<script setup lang="ts" generic="T extends Array<string>">import { atom } from '@epikodelabs/streamix'; const count = atom(0);</script><template>{{ count }}</template>`,
      '/workspace/src/Generic.vue',
    ) as { code: string };

    expect(transformed.code).toContain("useWritable(count, 'count')");
  });

  it('turns compiler errors into Vite errors with source locations', () => {
    const plugin = sxVue();

    expect(() => transformOf(plugin).call(
      context(),
      `
        <script setup>
        import { scope } from '@epikodelabs/streamix';
        const state = scope({ title: 'Ready' });
        </script>
        <template><input type="checkbox" v-model="state.title" /></template>
      `,
      '/workspace/src/Editor.vue',
    )).toThrowError(/Editor\.vue:\d+:\d+/);
  });

  it('rejects asynchronous derived formulas before Vue compiles the SFC', () => {
    const plugin = sxVue();

    expect(() => transformOf(plugin).call(
      context(),
      `
        <script setup>
        import { atom, derived } from '@epikodelabs/streamix';
        const source = atom(1);
        const doubled = derived(((async () => source * 2) as () => Promise<number>)!);
        </script>
        <template><p>{{ doubled }}</p></template>
      `,
      '/workspace/src/AsyncFormula.vue',
    )).toThrowError(/AsyncFormula\.vue:\d+:\d+[\s\S]*synchronously/);
  });

  it('builds with the inspector when introspection is on and completely without otherwise', () => {
    const sfc = `<script setup lang="ts">import { atom } from '@epikodelabs/streamix'; const count = atom(0);</script><template><button @click="count++">{{ count }}</button></template>`;
    const entry = `import { createApp } from 'vue';\ncreateApp({}).mount('#app');\n`;

    const on = sxVue({ introspection: true });
    const define = (on.config as any)?.call(on, {}, { command: 'build' });
    expect(define.define['import.meta.env.DEV']).toBe('true');
    const transform = transformOf(on);
    const enabledSfc = transform.call(context(), sfc, '/workspace/src/Counter.vue') as {
      code: string; map: ConstructorParameters<typeof SourceMap>[0];
    };
    expect(enabledSfc.code).toContain('__streamixDebug(atom(0)');
    expect(enabledSfc.code).toContain("useWritable(count, 'count')");
    expect(enabledSfc.map.sourcesContent).toEqual([sfc]);
    const beforeCount = enabledSfc.code.slice(0, enabledSfc.code.indexOf('const count') + 'const '.length).split('\n');
    const location = new SourceMap(enabledSfc.map).findEntry(beforeCount.length - 1, beforeCount.at(-1)!.length);
    expect(location).toEqual(jasmine.objectContaining({ originalLine: 0, originalColumn: sfc.indexOf('count =') }));
    const enabledEntry = transform.call(context(), entry, '/workspace/src/main.ts') as typeof enabledSfc;
    expect(enabledEntry.code).toContain("import '@epikodelabs/streamix/introspection/activate';");
    expect(enabledEntry.code).toContain('__streamixMount();');
    expect(enabledEntry.map.sourcesContent).toEqual([entry]);

    const off = transformOf(sxVue());
    const offSfc = off.call(context(), sfc, '/workspace/src/Counter.vue') as typeof enabledSfc;
    expect(offSfc.code).not.toContain('__streamixDebug');
    for (const { code, map } of [enabledSfc, offSfc]) {
      const beforeTag = code.slice(0, code.indexOf('<button') + 1).split('\n');
      const tagLocation = new SourceMap(map).findEntry(beforeTag.length - 1, beforeTag.at(-1)!.length);
      expect(tagLocation).toEqual(jasmine.objectContaining({ originalLine: 0, originalColumn: sfc.indexOf('<button') + 1 }));
    }
    expect(off.call(context(), entry, '/workspace/src/main.ts')).toBeNull();
  });

  it('retains inspector registration in an SFC without a setup template', () => {
    const source = `<script lang="ts">
      import { atom } from '@epikodelabs/streamix';
      export const count = atom(0);
    </script>`;
    const fileName = '/workspace/src/Store.vue';
    const transformed = transformOf(sxVue({ introspection: true })).call(context(), source, fileName) as {
      code: string; map: { sourcesContent: string[] };
    };
    expect(transformed.code).toContain('__streamixDebug(atom(0)');
    expect(transformed.map.sourcesContent).toEqual([source]);
    expect(transformOf(sxVue()).call(context(), source, fileName)).toBeNull();
  });

  it('lowers imported reactive shorthand in SFCs and standalone modules', async () => {
    const root = await mkdtemp(join(tmpdir(), 'streamix-vue-vite-imports-'));
    try {
      const app = join(root, 'app');
      await mkdir(app, { recursive: true });
      await writeFile(join(app, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          baseUrl: '.',
          paths: { '@epikodelabs/streamix': ['./streamix.d.ts'] },
          noLib: true,
          types: [],
        },
        include: ['*.ts'],
      }));
      await writeFile(join(app, 'streamix.d.ts'), [
        'export interface Readable<T> {',
        '  readonly value: T;',
        '  subscribe(callback: (value: T, previous: T) => void): () => void;',
        '}',
        'export declare function atom<T>(value: T): Readable<T>;',
        'export declare function derived<T>(callback: () => T): Readable<T>;',
      ].join('\n'));
      await writeFile(join(app, 'store.ts'), [
        "import { atom } from '@epikodelabs/streamix';",
        'export const count = atom(2);',
      ].join('\n'));

      const plugin = sxVue();
      const transform = transformOf(plugin);
      const sfc = `<script setup lang="ts">
import { derived } from '@epikodelabs/streamix';
import { count } from './store';
const summary = derived(() => count * 3);
</script><template>{{ summary }}</template>`;
      const sfcPath = join(app, 'Counter.vue');
      await writeFile(sfcPath, sfc);
      const sfcResult = transform.call(context(), sfc, sfcPath) as { code: string };
      expect(sfcResult.code).toContain('count.value * 3');

      const module = [
        "import { derived } from '@epikodelabs/streamix';",
        "import { count } from './store';",
        'export const summary = derived(() => count * 3);',
      ].join('\n');
      const modulePath = join(app, 'summary.ts');
      await writeFile(modulePath, module);
      const moduleResult = transform.call(context(), module, modulePath) as { code: string };
      expect(moduleResult.code).toContain('count.value * 3');
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it('reuses cached programs and invalidates only the project containing the edit', async () => {
    const root = await mkdtemp(join(tmpdir(), 'streamix-vue-vite-watch-'));
    try {
      const projectA = join(root, 'a#workspace');
      const projectB = join(root, 'b#workspace');
      await mkdir(projectA, { recursive: true });
      await mkdir(projectB, { recursive: true });
      const config = JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler' },
        include: ['*.ts'],
      });
      await writeFile(join(projectA, 'tsconfig.json'), config);
      await writeFile(join(projectB, 'tsconfig.json'), config);
      const fileA = join(projectA, 'a.ts');
      const fileB = join(projectB, 'b.ts');
      const originalA = `import { atom } from '@epikodelabs/streamix';\nexport const count = atom(0);`;
      const sourceB = `import { atom } from '@epikodelabs/streamix';\nexport const title = atom('b');`;
      await writeFile(fileA, originalA);
      await writeFile(fileB, sourceB);

      const plugin = sxVue({ introspection: true });
      const transform = (source: string, path: string) =>
        transformOf(plugin).call(context(), source, path) as { code: string };
      const watchChange = watchChangeOf(plugin);

      transform(originalA, `${fileA}?vue&type=script`);
      transform(sourceB, fileB);

      const readFileSpy = spyOn(ts.sys, 'readFile').and.callThrough();
      const editedA = `import { atom } from '@epikodelabs/streamix';\nexport const count = atom(1);`;
      await writeFile(fileA, editedA);
      watchChange(`${fileA}#watch`, { event: 'update' });

      readFileSpy.calls.reset();
      const rebuilt = transform(editedA, fileA); // A rebuilds: config plus source reads
      const rebuildReads = readFileSpy.calls.count();

      readFileSpy.calls.reset();
      transform(sourceB, fileB); // B stays cached: only its config is read
      const cachedReads = readFileSpy.calls.count();
      readFileSpy.and.callThrough();

      expect(rebuilt.code).toContain('__streamixDebug(atom(1)');
      expect(rebuildReads).toBeGreaterThan(1);
      expect(cachedReads).toBe(1);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);

  it('drops a cached SFC program when the authored SFC changes on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'streamix-vue-vite-sfc-'));
    try {
      const app = join(root, 'demo.ts#archive');
      await mkdir(app, { recursive: true });
      await writeFile(join(app, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', noLib: true, types: [] },
        files: ['marker.ts'],
      }));
      // A real TS root keeps this fixture off the workspace fallback graph.
      await writeFile(join(app, 'marker.ts'), 'export const marker = 1;');
      const sfcPath = join(app, 'Counter.vue');
      const sfcSource = `<script setup lang="ts">import { atom } from '@epikodelabs/streamix'; const count = atom(0);</script><template><button @click="count++">{{ count }}</button></template>`;
      await writeFile(sfcPath, sfcSource);

      const plugin = sxVue({ introspection: true });
      const transform = (source: string, path: string) =>
        transformOf(plugin).call(context(), source, path) as { code: string };
      const watchChange = watchChangeOf(plugin);

      const instrumented = transform(sfcSource, `${sfcPath}?direct`) as { code: string };
      expect(instrumented.code).toContain('__streamixDebug(atom(0)');

      const readFileSpy = spyOn(ts.sys, 'readFile').and.callThrough();
      const marker = join(app, 'marker.ts').replace(/\\/g, '/');
      const reads = () => readFileSpy.calls.allArgs().map(([file]) => file.replace(/\\/g, '/'));
      transform(sfcSource, sfcPath);
      expect(reads()).not.toContain(marker);
      readFileSpy.calls.reset();

      // The semantic program holds the virtual `Counter.vue.ts` overlay, never
      // the authored SFC file, so the SFC's own watch event must drop it —
      // the in-memory script text alone cannot prove staleness here.
      watchChange(`${sfcPath}?direct`, { event: 'update' });

      transform(sfcSource, sfcPath);
      expect(reads()).toContain(marker);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 30_000);
});

function context(): { warn: (message: string) => void; error: (message: string) => never } {
  return {
    warn: () => undefined,
    error: (message: string): never => { throw new Error(message); },
  };
}

function transformOf(plugin: ReturnType<typeof sxVue>): (source: string, id: string) => unknown {
  const transform = plugin.transform!;
  return (typeof transform === 'function' ? transform : transform.handler) as (source: string, id: string) => unknown;
}

function watchChangeOf(plugin: ReturnType<typeof sxVue>): (id: string, change: { event: 'create' | 'update' | 'delete' }) => unknown {
  const watchChange = plugin.watchChange!;
  return (typeof watchChange === 'function' ? watchChange : watchChange.handler) as
    (id: string, change: { event: 'create' | 'update' | 'delete' }) => unknown;
}
