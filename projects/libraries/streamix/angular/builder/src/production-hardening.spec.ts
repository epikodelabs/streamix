import { schema } from '@angular-devkit/core';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateProject, regenerateAngularFile } from './generate-project';

async function fixture(component: string): Promise<{
  root: string;
  sourceRoot: string;
  appRoot: string;
  dispose(): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'streamix-angular-release-'));
  const appRoot = join(root, 'projects/apps/demo');
  const sourceRoot = 'projects/apps/demo/src';
  await mkdir(join(appRoot, 'src'), { recursive: true });
  await writeFile(join(appRoot, 'tsconfig.app.json'), JSON.stringify({
    compilerOptions: { target: 'ES2022', experimentalDecorators: true, strict: true },
    include: ['src/**/*.ts'],
  }));
  await writeFile(join(appRoot, 'src', 'component.ts'), component);
  await writeFile(join(appRoot, 'src', 'globals.d.ts'), [
    'declare function Component(metadata: unknown): ClassDecorator;',
    'declare function atom<T>(value: T): { type: string; value: T; subscribe(cb:()=>void):void };',
  ].join('\n'));
  return { root, sourceRoot, appRoot, dispose: () => rm(root, { force: true, recursive: true }) };
}

describe('Angular production compiler fail-closed boundaries', () => {
  it('accepts delegated Angular CLI option shapes in the matching target schema', async () => {
    const builder = 'projects/libraries/streamix/angular/builder';
    const registry = new schema.CoreSchemaRegistry();
    const compile = async (name: string) =>
      registry.compile(JSON.parse(await readFile(join(builder, name), 'utf8')));
    const build = await compile('schema.json');
    const serve = await compile('schema-dev-server.json');
    const options = { delegateTarget: 'demo:application', sourceRoot: 'projects/apps/demo/src' };
    const buildOptions = {
      outputPath: 'dist/demo', outputHashing: 'bundles', assets: ['public'], styles: ['global.css'],
      index: 'index.html', tsConfig: 'tsconfig.app.json', localize: ['en'],
      fileReplacements: [{ replace: 'env.ts', with: 'env.prod.ts' }],
      budgets: [{ type: 'initial', maximumWarning: '300kb' }], subresourceIntegrity: true,
    };
    const serveOptions = { buildTarget: 'demo:application', allowedHosts: true, prebundle: { exclude: ['demo'] } };
    expect((await build({ ...options, ...buildOptions })).success).toBeTrue();
    expect((await serve({ ...options, ...serveOptions })).success).toBeTrue();
    expect((await build({ ...options, ...serveOptions })).success).toBeFalse();
    expect((await serve({ ...options, ...buildOptions })).success).toBeFalse();
  });

  it('validates with lowering disabled and preserves authored components and the debug entry', async () => {
    const component = '@Component({template:`<p>{{ count.value }}</p>`}) export class App { count = atom(1); }';
    const entry = 'import "./component";';
    const f = await fixture(component);
    try {
      await writeFile(join(f.appRoot, 'src', 'main.ts'), entry);
      const options = { workspaceRoot: f.root, sourceRoot: f.sourceRoot, lowering: false };
      for (const introspection of [false, true]) {
        await generateProject({ ...options, introspection });
        const output = join(f.root, '.angular/.streamix/demo/src');
        expect(await readFile(join(output, 'component.ts'), 'utf8')).toBe(component);
        expect(await readFile(join(output, 'main.ts'), 'utf8')).toBe(entry);
      }
      await writeFile(join(f.appRoot, 'src', 'component.ts'), component.replace('template:`<p>{{ count.value }}</p>`', 'templateUrl:"../outside.html"'));
      await expectAsync(generateProject(options)).toBeRejectedWithError(/must resolve to an HTML file within sourceRoot/);
    } finally { await f.dispose(); }
  });

  it('refuses templateUrl targets outside the source root rather than reading arbitrary files', async () => {
    const f = await fixture('@Component({templateUrl:"../shared/tpl.html"}) export class App { count = atom(1); }');
    try {
      await expectAsync(generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot }))
        .toBeRejectedWithError(/must resolve to an HTML file within sourceRoot/);
    } finally { await f.dispose(); }
  });

  it('permits ordinary Angular external templates even with an unrelated reactive service', async () => {
    const f = await fixture([
      'class Store { count = atom(1); }',
      '@Component({templateUrl:"../shared/external.html"}) export class App { count = 1; }',
    ].join('\n'));
    try {
      await generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot });
      const copied = await readFile(join(f.root, '.angular/.streamix/demo/src/component.ts'), 'utf8');
      expect(copied).toContain('templateUrl:"../shared/external.html"');
    } finally { await f.dispose(); }
  });

  it('lowers imported reactive shorthand in component formulas', async () => {
    const f = await fixture('@Component({template:``}) export class App {}');
    try {
      const types = join(f.root, 'node_modules/@epikodelabs/streamix');
      await mkdir(types, { recursive: true });
      await writeFile(join(types, 'package.json'), JSON.stringify({
        name: '@epikodelabs/streamix',
        types: 'index.d.ts',
      }));
      await writeFile(join(types, 'index.d.ts'), [
        'export interface Readable<T> {',
        "  readonly type: 'atom';",
        '  readonly value: T;',
        '  subscribe(callback: (value: T, previous: T) => void): () => void;',
        '}',
        'export declare function atom<T>(value: T): Readable<T>;',
        'export declare function derived<T>(callback: () => T): Readable<T>;',
        'export declare function flow<T>(source: AsyncIterable<T>): Readable<T>;',
      ].join('\n'));
      await writeFile(join(f.appRoot, 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ES2022',
          moduleResolution: 'Bundler',
          experimentalDecorators: true,
          strict: true,
        },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(f.appRoot, 'src', 'store.ts'), [
        "import { atom } from '@epikodelabs/streamix';",
        'export const count = atom(2);',
      ].join('\n'));
      await writeFile(join(f.appRoot, 'src', 'component.ts'), [
        "import { derived } from '@epikodelabs/streamix';",
        "import { count } from './store';",
        '@Component({template:``}) export class App { summary = derived(() => count * 3); }',
      ].join('\n'));

      await generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot });

      const copied = await readFile(join(f.root, '.angular/.streamix/demo/src/component.ts'), 'utf8');
      expect(copied).toContain('count.value * 3');
    } finally { await f.dispose(); }
  });

  it('mirrors the installed @angular/build option and definition surface', async () => {
    interface JsonSchema {
      properties?: Record<string, unknown>;
      definitions?: Record<string, unknown>;
    }
    const read = async (path: string): Promise<JsonSchema> =>
      JSON.parse(await readFile(path, 'utf8')) as JsonSchema;
    const wrapperOnly = new Set(['delegateTarget', 'introspection', 'lowering', 'sourceRoot']);

    const cases = [
      {
        label: 'application',
        upstream: 'node_modules/@angular/build/src/builders/application/schema.json',
        wrapper: 'projects/libraries/streamix/angular/builder/schema.json',
      },
      {
        label: 'dev-server',
        upstream: 'node_modules/@angular/build/src/builders/dev-server/schema.json',
        wrapper: 'projects/libraries/streamix/angular/builder/schema-dev-server.json',
      },
    ];

    for (const { label, upstream, wrapper } of cases) {
      const upstreamSchema = await read(upstream);
      const wrapperSchema = await read(wrapper);

      expect(Object.keys(wrapperSchema.properties ?? {}))
        .withContext(`${label}: every delegated option is exposed`)
        .toEqual(jasmine.arrayContaining(Object.keys(upstreamSchema.properties ?? {})));
      expect(Object.keys(wrapperSchema.properties ?? {})
        .filter(key => !(key in (upstreamSchema.properties ?? {})))
        .sort())
        .withContext(`${label}: only builder-owned options are added`)
        .toEqual([...wrapperOnly].sort());
      expect(Object.keys(wrapperSchema.definitions ?? {}))
        .withContext(`${label}: every delegated definition is exposed`)
        .toEqual(jasmine.arrayContaining(Object.keys(upstreamSchema.definitions ?? {})));
    }
  });

  it('refuses multiple reactive components in one file rather than adopting one arbitrarily', async () => {
    const f = await fixture([
      '@Component({template:`<p>one</p>`}) export class One { count = atom(1); }',
      '@Component({template:`<p>two</p>`}) export class Two { count = atom(2); }',
    ].join('\n'));
    try {
      await expectAsync(generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot }))
        .toBeRejectedWithError(/multiple @Component classes/);
    } finally { await f.dispose(); }
  });

  it('reports missing project configuration directly', async () => {
    const f = await fixture('@Component({template:`<p>static</p>`}) export class App {}');
    try {
      await rm(join(f.appRoot, 'tsconfig.app.json'));
      await expectAsync(generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot }))
        .toBeRejectedWithError(/could not read.*tsconfig.app.json/);
    } finally { await f.dispose(); }
  });

  it('reports invalid compiler options in full and watch builds', async () => {
    const f = await fixture('@Component({template:`<p>static</p>`}) export class App {}');
    try {
      await generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot });
      await writeFile(join(f.appRoot, 'tsconfig.app.json'), '{"compilerOptions":{"module":"bogus"}}');
      const error = /tsconfig\.app\.json:[\s\S]*--module/;
      await expectAsync(generateProject({ workspaceRoot: f.root, sourceRoot: f.sourceRoot }))
        .toBeRejectedWithError(error);
      await expectAsync(regenerateAngularFile(f.root, f.sourceRoot, 'component.ts'))
        .toBeRejectedWithError(error);
    } finally {
      await f.dispose();
    }
  });
});
