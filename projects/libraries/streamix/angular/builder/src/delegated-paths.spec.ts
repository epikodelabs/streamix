import fs from 'node:fs';
import fsPromises, { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { Architect, createBuilder } from '@angular-devkit/architect';
import { TestingArchitectHost } from '@angular-devkit/architect/testing/index.js';
import { buildApplication, type ApplicationBuilderOptions } from '@angular/build';
import { logging } from '@angular-devkit/core';
import { concat, defer, NEVER } from 'rxjs';
import { virtualApplicationPathOverrides } from '@epikodelabs/streamix/compiler';
import { applicationBuilder as angular } from './application';
import { applicationBuilder as react } from '../../../react/builder/src/application';
import { applicationBuilder as vue } from '../../../vue/builder/src/application';
import { viteBuilder } from '../../../vue/builder/src/vite';

describe('virtual application delegate paths', () => {
  const sourceRoot = 'projects/apps/demo/src';
  const virtualRoot = '.angular/.streamix/demo/src';

  it('maps replacement endpoints independently and preserves absent SSR files and boolean options', () => {
    const configured = {
      fileReplacements: [
        { replace: './projects\\apps\\demo\\src\\env.ts', with: 'shared/production.ts' },
        { replace: 'projects/apps/demo/src-backup/env.ts', with: sourceRoot + '/env.prod.ts' },
      ],
      server: sourceRoot + '/missing.ts',
      ssr: { entry: sourceRoot + '/server.ts', experimentalPlatform: 'node' },
      prerender: { routesFile: sourceRoot + '/routes.txt' },
    };
    expect(virtualApplicationPathOverrides(configured, {
      prerender: false, ssr: { experimentalPlatform: 'neutral' },
    }, sourceRoot, virtualRoot,
      path => path === virtualRoot + '/server.ts')).toEqual({
      fileReplacements: [
        { replace: virtualRoot + '/env.ts', with: 'shared/production.ts' },
        { replace: 'projects/apps/demo/src-backup/env.ts', with: virtualRoot + '/env.prod.ts' },
      ],
      ssr: { entry: virtualRoot + '/server.ts', experimentalPlatform: 'neutral' },
    });
  });

  for (const [framework, builder] of Object.entries({ angular, react, vue })) {
    it(`replays source edits after the initial copy using fallback watchers for ${framework}`, async () => {
      const dist = join(process.cwd(), 'dist');
      await mkdir(dist, { recursive: true });
      const workspace = await mkdtemp(join(dist, 'streamix-startup-watch-'));
      const authored = join(workspace, sourceRoot, 'nested', 'fixture.txt');
      const generated = join(workspace, virtualRoot, 'nested', 'fixture.txt');
      const originalWatch = fs.watch;
      const originalCopy = fsPromises.cp;
      const originalRename = fsPromises.rename;
      const generatedSource = join(workspace, virtualRoot);
      let installAttempts = 0;
      spyOn(fsPromises, 'rename').and.callFake(async (source, destination) => {
        if (destination === generatedSource && ++installAttempts === 1) {
          throw Object.assign(new Error('Temporary generated directory lock'), { code: 'EPERM' });
        }
        await originalRename(source, destination);
      });
      let watchingNestedDirectory = false;
      spyOn(fs, 'watch').and.callFake((...args: unknown[]) => {
        const [filename, options] = args;
        if (filename === join(workspace, sourceRoot) && typeof options === 'object' && options !== null && 'recursive' in options && options.recursive) {
          throw new Error('Recursive watching unavailable in this fixture');
        }
        if (filename === join(workspace, sourceRoot, 'nested')) watchingNestedDirectory = true;
        return Reflect.apply(originalWatch, fs, args);
      });
      let edited = false;
      const delegateStopped = Promise.withResolvers<void>();
      spyOn(fsPromises, 'cp').and.callFake(async (source, destination, options) => {
        await originalCopy(source, destination, options);
        if (!edited && source === join(workspace, sourceRoot)) {
          expect(watchingNestedDirectory).toBeTrue();
          edited = true;
          await writeFile(authored, 'edited during generation');
          // Let the watcher deliver the event while the initial copy is still in flight.
          await delay(100);
        }
      });
      syncBuiltinESMExports();
      try {
        await mkdir(join(workspace, sourceRoot, 'nested'), { recursive: true });
        await writeFile(authored, 'initial');
        await writeFile(join(workspace, sourceRoot, 'main.ts'), 'export {};');
        if (framework === 'angular') {
          await writeFile(join(workspace, sourceRoot, '../tsconfig.app.json'),
            JSON.stringify({ compilerOptions: { types: [] }, include: ['src/**/*.ts'] }));
        }

        const host = new TestingArchitectHost(workspace, workspace);
        host.addBuilder('fixture:streamix', builder);
        host.addBuilder('fixture:delegate', createBuilder((_options, context) => {
          context.addTeardown(delegateStopped.resolve);
          const checkGeneratedFile = defer(async () => {
            for (let attempt = 0; attempt < 100; attempt++) {
              if (await readFile(generated, 'utf8') === 'edited during generation') return { success: true };
              await delay(25);
            }
            return { success: false };
          });
          return concat(checkGeneratedFile, NEVER);
        }));
        host.addTarget({ project: 'demo', target: 'build' }, 'fixture:streamix', {
          sourceRoot, delegateTarget: 'demo:delegate', watch: true,
        });
        host.addTarget({ project: 'demo', target: 'delegate' }, 'fixture:delegate', {});
        const run = await new Architect(host).scheduleTarget({ project: 'demo', target: 'build' });
        try {
          expect((await run.result).success).toBeTrue();
          expect(edited).toBeTrue();
          expect(installAttempts).toBeGreaterThan(1);
        } finally {
          await run.stop();
        }
        await delegateStopped.promise;
      } finally {
        fs.watch = originalWatch;
        fsPromises.cp = originalCopy;
        fsPromises.rename = originalRename;
        syncBuiltinESMExports();
        await rm(workspace, { recursive: true, force: true });
      }
    }, 30_000);

    it(`continues watcher teardown after close errors and preserves the generation error for ${framework}`, async () => {
      const dist = join(process.cwd(), 'dist');
      await mkdir(dist, { recursive: true });
      const workspace = await mkdtemp(join(dist, 'streamix-failed-startup-'));
      const authored = join(workspace, sourceRoot);
      const library = join(workspace, 'shared');
      const roots = [authored, library];
      const originalWatch = fs.watch;
      const originalCopy = fsPromises.cp;
      const close = jasmine.createSpy('close watcher');
      spyOn(fs, 'watch').and.callFake((...args: unknown[]) => {
        const [filename, options] = args;
        const root = roots.find(path => filename === path);
        if (root && typeof options === 'object' && options !== null && 'recursive' in options && options.recursive) {
          throw new Error('Recursive watching unavailable in this fixture');
        }
        const watcher: fs.FSWatcher = Reflect.apply(originalWatch, fs, args);
        if (root || roots.some(path => filename === join(path, 'nested'))) {
          const closeWatcher = watcher.close.bind(watcher);
          watcher.close = () => {
            close(filename);
            closeWatcher();
            if (root) throw new Error('watcher close fixture failed');
          };
        }
        return watcher;
      });
      spyOn(fsPromises, 'cp').and.callFake(async (source, destination, options) => {
        if (source === authored) throw new Error('initial generation fixture failed');
        await originalCopy(source, destination, options);
      });
      syncBuiltinESMExports();
      try {
        for (const root of roots) await mkdir(join(root, 'nested'), { recursive: true });
        await writeFile(join(authored, 'main.ts'), 'export {};');
        await writeFile(join(authored, '../tsconfig.app.json'), JSON.stringify({
          compilerOptions: { types: [], paths: { '@fixture/*': ['../../../shared/*'] } },
          include: ['src/**/*.ts'],
        }));

        const host = new TestingArchitectHost(workspace, workspace);
        host.addBuilder('fixture:streamix', builder);
        const delegate = jasmine.createSpy('delegate').and.returnValue({ success: true });
        host.addBuilder('fixture:delegate', createBuilder(delegate));
        host.addTarget({ project: 'demo', target: 'build' }, 'fixture:streamix', {
          sourceRoot, delegateTarget: 'demo:delegate', watch: true,
        });
        host.addTarget({ project: 'demo', target: 'delegate' }, 'fixture:delegate', {});
        const run = await new Architect(host).scheduleTarget({ project: 'demo', target: 'build' });
        try {
          await expectAsync(run.result).toBeRejectedWithError('initial generation fixture failed');
          expect(close).toHaveBeenCalledTimes(4);
          for (const root of roots) {
            expect(close).toHaveBeenCalledWith(root);
            expect(close).toHaveBeenCalledWith(join(root, 'nested'));
          }
          expect(delegate).not.toHaveBeenCalled();
        } finally {
          await run.stop();
        }
      } finally {
        fs.watch = originalWatch;
        fsPromises.cp = originalCopy;
        syncBuiltinESMExports();
        await rm(workspace, { recursive: true, force: true });
      }
    });

    it(`resolves delegate targets with whitespace around either segment for ${framework}`, async () => {
      const dist = join(process.cwd(), 'dist');
      await mkdir(dist, { recursive: true });
      const workspace = await mkdtemp(join(dist, 'streamix-delegate-target-'));
      try {
        const authored = join(workspace, sourceRoot);
        await mkdir(authored, { recursive: true });
        await writeFile(join(authored, 'main.ts'), 'export {};');
        if (framework === 'angular') {
          await writeFile(join(authored, '../tsconfig.app.json'),
            JSON.stringify({ compilerOptions: { types: [] }, include: ['src/**/*.ts'] }));
        }

        const host = new TestingArchitectHost(workspace, workspace);
        host.addBuilder('fixture:streamix', builder);
        host.addBuilder('fixture:delegate', createBuilder((_options, context) => {
          expect(context.target).toEqual({ project: 'demo', target: 'application' });
          return { success: true };
        }));
        host.addTarget({ project: 'demo', target: 'application' }, 'fixture:delegate', {});
        host.addTarget({ project: 'demo', target: 'build' }, 'fixture:streamix', { sourceRoot });
        const architect = new Architect(host);
        for (const delegateTarget of ['demo: application', ' demo:application']) {
          const run = await architect.scheduleTarget({ project: 'demo', target: 'build' }, { delegateTarget });
          try {
            expect((await run.result).success).withContext(delegateTarget).toBeTrue();
          } finally {
            await run.stop();
          }
        }
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }, 30_000);

    for (const delegateTarget of ['demo:application:extra', 'demo', 'demo:', ':application', 'demo: ', '  :application']) {
      it(`rejects malformed delegate target ${delegateTarget} for ${framework}`, async () => {
        const workspace = process.cwd();
        const host = new TestingArchitectHost(workspace, workspace);
        host.addBuilder('fixture:streamix', builder);
        host.addTarget({ project: 'demo', target: 'build' }, 'fixture:streamix', { sourceRoot, delegateTarget });
        const run = await new Architect(host).scheduleTarget({ project: 'demo', target: 'build' });
        try {
          await expectAsync(run.result).toBeRejectedWithError(/project:target/);
        } finally {
          await run.stop();
        }
      });
    }
  }

  for (const [framework, builder] of Object.entries({ angular, react })) {
    it(`builds production replacements and generated server code for ${framework}`, async () => {
      const dist = join(process.cwd(), 'dist');
      await mkdir(dist, { recursive: true });
      const workspace = await mkdtemp(join(dist, 'streamix-delegated-paths-'));
      try {
        const source = join(workspace, sourceRoot);
        await mkdir(source, { recursive: true });
        const write = (file: string, body: string) => writeFile(join(source, file), body);
        const angularApp = framework === 'angular';
        const app = angularApp ? 'app.ts' : 'app.tsx';
        await writeFile(join(workspace, 'tsconfig.json'), JSON.stringify({
          compilerOptions: {
            target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
            experimentalDecorators: true, jsx: 'react-jsx', skipLibCheck: true, types: [],
          },
          include: [sourceRoot + '/**/*'],
        }));
        await writeFile(join(source, '../tsconfig.app.json'), JSON.stringify({
          extends: '../../../tsconfig.json', include: ['src/**/*'],
        }));
        await write('types.ts', `
          declare module '@epikodelabs/streamix' {
            export interface Writable<T> { type: 'atom'; value: T; subscribe(cb: () => void): () => void; set(value: T): void; }
            export function atom<T>(value: T): Writable<T>;
          }
          declare module '@epikodelabs/streamix/angular';
          declare module '@epikodelabs/streamix/react';
        `);
        await write('env.ts', 'export const label = "fixture-development";');
        await write('env.prod.ts', 'export const label = "fixture-production";');
        await write('main.ts', 'console.log("wrong-browser-entry");');
        await write('client.ts', 'import { label } from "./env"; console.log(label);');
        await write('index.html', '<!doctype html><html><head><title>Fixture</title></head><body><fixture-app></fixture-app></body></html>');
        await write('routes.txt', '/fixture');
        await write('main.server.ts', 'export { App as default } from "./app";');
        await write('server.ts', 'export { App as handler } from "./app";');
        await write(app, angularApp ? `
          import { Component } from '@angular/core';
          import { atom } from '@epikodelabs/streamix';
          @Component({ selector: 'fixture-app', template: '@if (visible) { <p>compiled block</p> }' })
          export class App { readonly visible = atom(true); }
        ` : `
          import { atom } from '@epikodelabs/streamix';
          const count = atom(1);
          export function App() { return <output>{count}</output>; }
        `);

        const host = new TestingArchitectHost(workspace, workspace);
        host.getProjectMetadata = async () => ({
          root: 'projects/apps/demo', sourceRoot, cli: { cache: { enabled: false } },
        });
        host.addBuilder('fixture:streamix', builder);
        host.addBuilder('@angular/build:application', createBuilder((options, context) => {
          expect(options['browser']).toBe(virtualRoot + '/client.ts');
          expect(options['server']).toBe(virtualRoot + '/main.server.ts');
          expect(options['ssr']).toEqual({ entry: virtualRoot + '/server.ts' });
          expect(options['prerender']).toEqual({ routesFile: virtualRoot + '/routes.txt', discoverRoutes: false });
          // Compile both server bundles without loading the external SSR engine.
          const application = { ...(options as ApplicationBuilderOptions), partialSSRBuild: true };
          return buildApplication(application, context);
        }));
        host.addTarget({ project: 'demo', target: 'build', configuration: 'production' }, 'fixture:streamix', {
          sourceRoot, delegateTarget: 'demo:application',
        });
        host.addTarget({ project: 'demo', target: 'application', configuration: 'production' }, '@angular/build:application', {
          browser: sourceRoot + '/client.ts', tsConfig: '.angular/.streamix/demo/tsconfig.app.json',
          outputPath: 'out', index: sourceRoot + '/index.html', optimization: false, progress: false,
          outputMode: 'server', server: sourceRoot + '/main.server.ts',
          ssr: { entry: sourceRoot + '/server.ts' },
          prerender: { routesFile: sourceRoot + '/routes.txt', discoverRoutes: false },
          fileReplacements: [{ replace: sourceRoot + '/env.ts', with: sourceRoot + '/env.prod.ts' }],
          externalDependencies: [
            '@angular/ssr', '@epikodelabs/streamix', '@epikodelabs/streamix/angular', '@epikodelabs/streamix/react',
          ],
        });
        const logger = new logging.Logger('fixture');
        const messages: string[] = [];
        const log = logger.subscribe(entry => messages.push(entry.message));
        const run = await new Architect(host).scheduleTarget(
          { project: 'demo', target: 'build', configuration: 'production' }, {}, { logger },
        );
        try {
          const result = await run.result;
          expect(result.success).withContext(messages.join('\n')).toBeTrue();
          if (!result.success) return;
          const browser = await readFile(join(workspace, 'out/browser/main.js'), 'utf8');
          expect(browser).toContain('fixture-production');
          expect(browser).not.toContain('fixture-development');
          const server = await readFile(join(workspace, 'out/server/main.server.mjs'), 'utf8');
          const entry = await readFile(join(workspace, 'out/server/server.mjs'), 'utf8');
          expect(entry).toContain('handler');
          const marker = angularApp ? 'data-sx-block' : 'useStreamixSource';
          // The entry and bootstrap can share the compiled component in a chunk.
          const chunks = await Promise.all((await readdir(join(workspace, 'out/server')))
            .filter(file => file.startsWith('chunk-') && file.endsWith('.mjs'))
            .map(file => readFile(join(workspace, 'out/server', file), 'utf8')));
          expect([server, entry, ...chunks].join('\n')).toContain(marker);
        } finally {
          await run.stop();
          log.unsubscribe();
        }
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }, 60_000);
  }

  it('builds Vue SSR from virtual copies of absolute authored Vite entries and aliases', async () => {
    const dist = join(process.cwd(), 'dist');
    await mkdir(dist, { recursive: true });
    const workspace = await mkdtemp(join(dist, 'streamix-vue-delegate-'));
    try {
      const source = join(workspace, sourceRoot);
      await mkdir(source, { recursive: true });
      const write = (file: string, body: string) => writeFile(join(source, file), body);
      await write('env.ts', 'export const label = "fixture-development";');
      await write('env.prod.ts', 'export const label = "fixture-production";');
      await write('server.ts', 'export { label } from "@fixture-env"; export { default as App } from "./App.vue";');
      await write('App.vue', `
        <script setup>
          import { atom } from '@epikodelabs/streamix';
          const count = atom(1);
        </script>
        <template><output>{{ count }}</output></template>
      `);
      await write('vite.config.ts', `
        import { resolve } from 'node:path';
        import { writeFileSync } from 'node:fs';
        const authored = ${JSON.stringify(source)};
        const entry = resolve(authored, 'server.ts');
        const external = resolve(authored, '../external.ts');
        export default ({ mode }) => ({
          resolve: { alias: {
            '@fixture-env': resolve(authored, mode === 'production' ? 'env.prod.ts' : 'env.ts'),
            '@external': external,
          } },
          build: {
            ssr: entry,
            rolldownOptions: {
              input: { server: entry },
              external: ['@epikodelabs/streamix', '@epikodelabs/streamix/vue'],
            },
          },
          plugins: [{
            name: 'verify-virtual-inputs',
            configResolved(config) {
              const normalize = path => path.replaceAll('\\\\', '/');
              const expectedEntry = normalize(resolve(config.root, 'server.ts'));
              const aliases = new Map(config.resolve.alias.map(({ find, replacement }) => [find, replacement]));
              const actual = {
                ssr: normalize(config.build.ssr),
                input: normalize(config.build.rolldownOptions.input.server),
                envAlias: normalize(aliases.get('@fixture-env')),
                externalAlias: normalize(aliases.get('@external')),
              };
              const expected = {
                ssr: expectedEntry,
                input: expectedEntry,
                envAlias: normalize(resolve(config.root, 'env.prod.ts')),
                externalAlias: normalize(external),
              };
              if (JSON.stringify(actual) !== JSON.stringify(expected)) {
                writeFileSync(${JSON.stringify(join(process.cwd(), 'tmp', 'vite-config-debug.json'))},
                  JSON.stringify({ expected, actual, root: config.root }, null, 2));
                throw new Error('Expected virtual Vite paths and an untouched external alias');
              }
            },
          }],
        });
      `);
      const host = new TestingArchitectHost(workspace, workspace);
      host.addBuilder('fixture:vue', vue);
      host.addBuilder('@epikodelabs/streamix/vue/builder:vite', viteBuilder);
      host.addTarget({ project: 'demo', target: 'build', configuration: 'production' }, 'fixture:vue', {
        sourceRoot, delegateTarget: 'demo:vite',
      });
      host.addTarget({ project: 'demo', target: 'vite', configuration: 'production' }, '@epikodelabs/streamix/vue/builder:vite', {
        root: virtualRoot, outputPath: 'out',
      });
      const run = await new Architect(host).scheduleTarget({ project: 'demo', target: 'build', configuration: 'production' });
      try {
        expect((await run.result).success).toBeTrue();
        const output = join(workspace, 'out');
        const bundles = await Promise.all((await readdir(output))
          .filter(file => /\.[cm]?js$/.test(file))
          .map(file => readFile(join(output, file), 'utf8')));
        const server = bundles.join('\n');
        expect(server).toContain('fixture-production');
        expect(server).not.toContain('fixture-development');
        expect(server).toContain('useWritable');
      } finally {
        await run.stop();
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
