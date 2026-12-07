import { rewriteDerivedAtomReads } from './generate-project';

describe('Angular derived shorthand', () => {
  it('lowers lexically resolved local and namespace sources in inline formulas', () => {
    const result = rewriteDerivedAtomReads(`
      import * as sx from '@epikodelabs/streamix';
      import { atom, derived } from '@epikodelabs/streamix';
      const count = sx.atom(2);
      const doubled = sx.derived(() => count * 2);
      function local() { const value = atom(3); return derived(() => value * 2); }
      function shadow(sx) { const value = sx.atom(3); return sx.derived(() => value * 2); }
    `);
    expect(result).toContain('sx.derived(() => count.value * 2)');
    expect(result).toContain('derived(() => value.value * 2)');
    expect(result).toContain('sx.derived(() => value * 2)');
  });

  it('recognizes cast-wrapped class fields and debug wrappers in either order', () => {
    const transformed = rewriteDerivedAtomReads(`
      import { atom, derived, __streamixDebug as __streamixDebug_, type Writable } from '@epikodelabs/streamix';
      class Counter {
        count = (__streamixDebug_((atom(2) as Writable<number>), {})) satisfies Writable<number>;
        other = (__streamixDebug_(atom(3), {}) as Writable<number>);
        total = derived(() => this.count + this.other);
      }
    `);
    expect(transformed).toContain('derived(() => this.count.value + this.other.value)');
  });

  it('lowers reads through cast- and non-null-wrapped derived callbacks', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const total = derived((() => count * 2) as () => number);
      const other = derived((() => count * 3)!);
    `);
    expect(transformed).toContain('derived((() => count.value * 2) as () => number)');
    expect(transformed).toContain('derived((() => count.value * 3)!)');
  });

  it('keeps atoms passed to source-expecting methods in formulas', () => {
    const transformed = rewriteDerivedAtomReads(`
      import { atom, derived, pipe, share } from '@epikodelabs/streamix';
      const count = atom(1);
      const piped = derived(() => pipe(count, share()));
      const passed = derived(() => send(atomRef(count)));
      const valued = derived(() => send(count));
    `);
    expect(transformed).toContain('pipe(count, share())');
    expect(transformed).toContain('send(atomRef(count))');
    expect(transformed).toContain('send(count.value)');
  });

  it('rejects an asynchronous wrapped inline formula with its authored location', () => {
    const source = `import { derived } from '@epikodelabs/streamix';
const total = derived(((async () => 2) as () => Promise<number>)!);`;
    expect(() => rewriteDerivedAtomReads(source, 'counter.ts'))
      .toThrowError(/counter\.ts:2:\d+.*formulas must return synchronously/);
  });

  it('lowers arithmetic in shared named formulas and diagnoses ambiguous reads', () => {
    const source = `
      import { atom, derived } from '@epikodelabs/streamix';
      const count = atom(2);
      const multiply = () => count * 2;
      const alias = multiply;
      const capture = () => ({ count });
      async function load() { return 2; }
      function explicit() { return count.value; }
      function tracker(read) { return read(count); }
      function local() { const count = 5; return count * 2; }
      derived(explicit);
      derived(tracker);
      derived(local);
      function shadow(load) { return derived(load); }
    `;
    expect(rewriteDerivedAtomReads(source)).toBe(source);
    expect(rewriteDerivedAtomReads(source + 'derived(alias);')).toContain('const multiply = () => count.value * 2;');
    expect(rewriteDerivedAtomReads(source + 'derived(alias); multiply();'))
      .toContain('const multiply = () => count.value * 2;');
    expect(() => rewriteDerivedAtomReads(source + 'derived(capture); capture();'))
      .toThrowError(/named derived\(\) formula must read count.value/);
    expect(() => rewriteDerivedAtomReads(source + 'derived(load);'))
      .toThrowError(/formulas must return synchronously/);
    expect(rewriteDerivedAtomReads(source + `
      function nestedSource() {
        const localCount = atom(3);
        const read = () => localCount * 2;
        return derived(read);
      }
    `)).toContain('const read = () => localCount.value * 2;');
    const explicitNested = source + `
      function explicitNestedSource() {
        const localCount = atom(3);
        const read = () => localCount.value * 2;
        return derived(read);
      }
    `;
    expect(rewriteDerivedAtomReads(explicitNested)).toBe(explicitNested);
    expect(() => rewriteDerivedAtomReads(source + `
      function nested() {
        const read = async () => 2;
        const alias = read;
        return derived(alias);
      }
    `)).toThrowError(/formulas must return synchronously/);
  });

  it('preserves explicit safeValue reads in derived formulas', () => {
    const output = rewriteDerivedAtomReads(`
      import { atom, derived } from '@epikodelabs/streamix';
      const count = atom(1);
      const doubled = derived(() => count.safeValue * 2);
    `);
    expect(output).toContain('count.safeValue * 2');
    expect(output).not.toContain('count.value.safeValue');
  });

  it('lowers chained derived and flow inputs, object members, and shorthand keys', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const doubled = derived(() => count * 2);
      const updates = flow([3]);
      const profile = atom({ name: 'Ada' });
      const summary = derived(() => ({ doubled, total: doubled + updates, name: profile.name }));
    `);
    expect(transformed).toContain('({ doubled: doubled.value, total: doubled.value + updates.value, name: profile.value.name })');
  });

  it('preserves explicit tracked reads regardless of the callback parameter name', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const total = derived(self => self(count) + self.read(count));
    `);
    expect(transformed).toContain('self(count) + self.read(count)');
  });

  it('respects lexical shadowing and unrelated class fields', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const total = derived(() => [1, 2].map(count => count * 2));
      class Reactive { count = atom(1); }
      class Plain { count = 4; total = derived(() => this.count * 2); }
    `);
    expect(transformed).toContain('map(count => count * 2)');
    expect(transformed).toContain('derived(() => this.count * 2)');
  });

  it('recognizes aliased and namespace Streamix factories', () => {
    const transformed = rewriteDerivedAtomReads(`
      import { atom as state, derived as computed } from '@epikodelabs/streamix';
      import * as sx from '@epikodelabs/streamix';
      const count = state(2);
      const total = computed(() => count * 2);
      const other = sx.atom(3);
      const label = sx.derived(() => other + total);
    `);
    expect(transformed).toContain('computed(() => count.value * 2)');
    expect(transformed).toContain('sx.derived(() => other.value + total.value)');
  });

  it('preserves explicit reads and avoids overlapping nested formula edits', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const summary = derived(() => {
        type Source = typeof count;
        return derived(() => count.value + count);
      });
    `);
    expect(transformed).toContain('type Source = typeof count;');
    expect(transformed).toContain('derived(() => count.value + count.value)');
    expect(transformed).not.toContain('.value.value');
  });

  it('does not adopt unrelated imports or shadowed factory functions', () => {
    const transformed = rewriteDerivedAtomReads(`
      import { atom } from 'other-library';
      const count = atom(2);
      const total = derived(() => count * 2);
      function plain(atom: (value: number) => number) {
        const local = atom(3);
        return derived(() => local * 2);
      }
    `);
    expect(transformed).toContain('derived(() => count * 2)');
    expect(transformed).toContain('derived(() => local * 2)');
  });

  it('lowers raw local atom reads inside a derived callback', () => {
    const transformed = rewriteDerivedAtomReads(`
      class Counter {
        price = atom(2);
        quantity = atom(3);
        total = derived(() => this.price * this.quantity);
      }
    `);

    expect(transformed).toContain('derived(() => this.price.value * this.quantity.value)');
  });

  it('lowers lexical atom reads inside a derived callback', () => {
    const transformed = rewriteDerivedAtomReads(`
      const price = atom(2);
      const quantity = atom(3);
      const total = derived(() => price * quantity);
    `);

    expect(transformed).toContain('derived(() => price.value * quantity.value)');
  });

  it('lowers standalone derived callbacks to tracked value reads', () => {
    const transformed = rewriteDerivedAtomReads(`
      const count = atom(2);
      const summary = derived(() => count);
    `);

    expect(transformed).toContain('derived(() => count.value)');
  });
});


describe('external Angular component templates', () => {
  it('adopts cast-wrapped atom and scope fields for native bindings', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-cast-fields-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export interface Writable<T> { type: 'atom'; value: T; subscribe(cb: () => void): () => void; set(value: T): void; }
          export function atom<T>(value: T): Writable<T>;
          export function scope<T>(value: T): any;
        }
      `);
      await writeFile(join(src, 'counter.ts'), `
        import { atom, scope, type Writable } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<input [(value)]="model.title"><output>{{ count.value }}</output>' })
        export class Counter {
          count = (atom(2)) as Writable<number>;
          model = (scope({ title: 'ready' })) satisfies unknown;
        }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/counter.ts'), 'utf8');
      expect(generated).toContain('ctx.count');
      expect(generated).toMatch(/ctx\.model\.get\(['"]title['"]\)/);
      expect(generated).toMatch(/ctx\.model\.set\(['"]title['"],\s*event\.target\.value\)/);
      expect(generated).toContain('ownedScopes: () => [this.model]');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('disposes a component scope field even when the template has no bindings', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-scope-only-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function scope<T>(value: T): any;
        }
      `);
      await writeFile(join(src, 'panel.ts'), `
        import { scope } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<p>Static</p>' })
        export class Panel {
          model = scope({ title: 'ready' });
        }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/panel.ts'), 'utf8');
      // No compiled bindings, but the scope is still component-owned.
      expect(generated).toContain('ɵinstallSxCompiledView(');
      expect(generated).toContain('ownedScopes: () => [this.model]');
      expect(generated).not.toContain('ɵsetupSxBindings');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('tracks scope aliases and straight-line reassignments before view installation', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-constructor-scope-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function scope<T>(value: T): any;
        }
      `);
      await writeFile(join(src, 'panel.ts'), `
        import { scope } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<output>{{ model.title }}</output><p>{{ aliased.body }}</p><p>{{ plain.body }}</p><p>{{ replaced.newTitle }}</p>' })
        export class Panel {
          model: any;
          aliased: any;
          plain: any;
          replaced: any;

          constructor() {
            this.model = scope({ title: 'ready' });
            let local = scope({ body: 'draft' });
            this.aliased = local;
            local = { body: 'plain' };
            this.plain = local;
          }

          ngOnInit() {
            let local = scope({ oldTitle: 'old' });
            local = scope({ newTitle: 'new' });
            this.replaced = local;
          }
        }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/panel.ts'), 'utf8');
      // Constructor-created scopes are visible to template bindings and are
      // component-owned, including scopes passed through a local variable.
      expect(generated).toContain("model.get('title')");
      expect(generated).toContain("aliased.get('body')");
      expect(generated).toContain("replaced.get('newTitle')");
      expect(generated).toContain('{{ plain.body }}');
      expect(generated).not.toContain('plain.get(');
      expect(generated).toContain('ownedScopes: () => [this.model, this.aliased, this.replaced]');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('installs scope cleanup for a component without a compilable template', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-dynamic-template-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function scope<T>(value: T): any;
        }
      `);
      await writeFile(join(src, 'panel.ts'), `
        import { scope } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({})
        export class Panel {
          model = scope({ title: 'ready' });
        }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/panel.ts'), 'utf8');
      // No template to transform, but the scope still needs a lifetime owner.
      expect(generated).toContain('ɵinstallSxCompiledView(');
      expect(generated).toContain('ownedScopes: () => [this.model]');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('bridges nested scope values and leaves method members callable', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-nested-scope-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function scope<T>(value: T): any;
          export function method<T>(fn: T): T;
        }
      `);
      await writeFile(join(src, 'profile.ts'), `
        import { method, scope } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<output>{{ model.profile.name }}</output><button (click)="model.increment()">+</button>' })
        export class Profile {
          model = scope({
            profile: { name: 'Ada' },
            increment: method((self: any) => { self.profile.name = 'Grace'; }),
          });
        }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/profile.ts'), 'utf8');
      expect(generated).toContain("model.get('profile').get('name')");
      // The method member stays a method call; it is never treated as a source.
      expect(generated).toContain('ctx.model.increment()');
      expect(generated).not.toContain("model.get('increment')");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('passes through non-reactive components with unresolvable external templates', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-pass-through-template-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      const component = (url: string) =>
        `@Component({ templateUrl: "${url}" }) export class App { title = 'card'; }`;
      for (const url of ['../shared/card.html', 'missing.html', 'extensionless']) {
        await writeFile(join(src, 'app.ts'), component(url));
        await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
        const copied = await readFile(join(root, '.angular/.streamix/demo/src/app.ts'), 'utf8');
        expect(copied).withContext(url).toContain(`templateUrl: "${url}"`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('compiles an authored templateUrl without changing the authored HTML file', async () => {
    const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-external-template-'));
    try {
      const src = join(root, 'projects/apps/demo/src');
      await mkdir(src, { recursive: true });
      await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      const template = '<output>{{ count.value }}</output>';
      await writeFile(join(src, 'counter.html'), template);
      // Native value bindings are only adopted with resolver proof of a
      // genuine reactive source; the synthetic workspace must type `atom`.
      await writeFile(join(src, 'globals.d.ts'), [
        'declare module "@epikodelabs/streamix" {',
        '  export function atom<T>(value: T): { type: string; value: T; subscribe(cb: () => void): () => void };',
        '}',
      ].join('\n'));
      await generateProject({ workspaceRoot: root, sourceRoot: 'projects/apps/demo/src' });
      const generated = await readFile(join(root, '.angular/.streamix/demo/src/counter.ts'), 'utf8');
      expect(generated).toContain('template: `');
      expect(generated).not.toContain('templateUrl');
      // The authored-position map chains through esbuild like the React builder's.
      const map = JSON.parse(await readFile(join(root, '.angular/.streamix/demo/src/counter.ts.map'), 'utf8'));
      expect(map.version).toBe(3);
      expect(map.sources).toEqual(['projects/apps/demo/src/counter.ts']);
      expect(map.sourcesContent[0]).toContain('export class Counter');
      expect(generated.trimEnd().endsWith('//# sourceMappingURL=counter.ts.map')).toBe(true);
      expect(await readFile(join(src, 'counter.html'), 'utf8')).toBe(template);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


describe('Angular staged regeneration', () => {
  /** Content snapshot of every file under a tree, keyed by slash-relative path. */
  async function snapshotTree(root: string): Promise<Record<string, string>> {
    const { readdir, readFile } = await import('node:fs/promises');
    const { join, relative } = await import('node:path');
    const files: Record<string, string> = {};
    const walk = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walk(path);
        else files[relative(root, path).replace(/\\/g, '/')] = await readFile(path, 'utf8');
      }
    };
    await walk(root);
    return files;
  }

  it('preserves previously generated project when a later component fails compilation', async () => {
    const { mkdtemp, mkdir, readdir, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-staged-regeneration-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }}</output>');
      await generateProject({ workspaceRoot: root, sourceRoot });
      const before = await snapshotTree(join(root, '.angular'));
      await writeFile(join(src, 'broken.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<p>one</p>' }) export class One { count = atom(1); }
        @Component({ template: '<p>two</p>' }) export class Two { count = atom(2); }
      `);
      await expectAsync(generateProject({ workspaceRoot: root, sourceRoot }))
        .toBeRejectedWithError(/multiple @Component classes/);
      // The failed pass must not touch one byte of the served virtual tree.
      expect(await snapshotTree(join(root, '.angular'))).toEqual(before);
      const siblings = await readdir(join(root, '.angular/.streamix/demo'));
      expect(siblings.filter(name => name.includes('sx-stage') || name.includes('sx-backup'))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores the committed virtual project when the post-swap tsconfig install fails', async () => {
    const { mkdtemp, mkdir, readdir, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-tsconfig-rollback-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }}</output>');
      await generateProject({ workspaceRoot: root, sourceRoot });
      const virtualRoot = join(root, '.angular/.streamix/demo/src');
      const before = await snapshotTree(virtualRoot);
      // The swap succeeds and only the virtual config install fails. An empty
      // directory at that path makes the final rename fail on every platform.
      const configPath = join(root, '.angular/.streamix/demo/tsconfig.app.json');
      await rm(configPath, { force: true });
      await mkdir(configPath);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }} changed</output>');

      await expectAsync(generateProject({ workspaceRoot: root, sourceRoot })).toBeRejected();

      // The uncommitted generation is discarded, never served.
      expect(await snapshotTree(virtualRoot)).toEqual(before);
      const siblings = await readdir(join(root, '.angular/.streamix/demo'));
      expect(siblings.filter(name => /sx-(?:stage|backup|tmp)/.test(name))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('regenerates a single authored component in place on a watch edit', async () => {
    const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject, regenerateAngularFile } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-per-file-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }}</output>');
      await writeFile(join(src, 'globals.d.ts'), [
        'declare module "@epikodelabs/streamix" {',
        '  export function atom<T>(value: T): { type: string; value: T; subscribe(cb: () => void): () => void };',
        '}',
      ].join('\n'));
      await generateProject({ workspaceRoot: root, sourceRoot });
      const virtualPath = join(root, '.angular/.streamix/demo/src/counter.ts');
      const before = await readFile(virtualPath, 'utf8');
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(42); }
      `);
      await regenerateAngularFile(root, sourceRoot, 'counter.ts');
      const updated = await readFile(virtualPath, 'utf8');
      expect(updated).not.toBe(before);
      expect(updated).toContain('atom(42)');
      expect(updated).toContain('template: `');
      expect(JSON.parse(await readFile(`${virtualPath}.map`, 'utf8')).version).toBe(3);
      // Authored source stays clean; the virtual tree carries the rewrite.
      expect(await readFile(join(src, 'counter.ts'), 'utf8')).toContain('atom(42)');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('mirrors deletions and routes template edits through a full staged pass', async () => {
    const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject, regenerateAngularFile } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-per-file-delete-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }}</output>');
      await writeFile(join(src, 'globals.d.ts'), [
        'declare module "@epikodelabs/streamix" {',
        '  export function atom<T>(value: T): { type: string; value: T; subscribe(cb: () => void): () => void };',
        '}',
      ].join('\n'));
      await generateProject({ workspaceRoot: root, sourceRoot });
      const virtualPath = join(root, '.angular/.streamix/demo/src/counter.ts');
      // Deleting the authored component removes its virtual twin and map.
      await rm(join(src, 'counter.ts'));
      await regenerateAngularFile(root, sourceRoot, 'counter.ts');
      await expectAsync(readFile(virtualPath, 'utf8')).toBeRejected();
      await expectAsync(readFile(`${virtualPath}.map`, 'utf8')).toBeRejected();
      // A template edit can affect any component referencing it: full pass.
      await regenerateAngularFile(root, sourceRoot, 'counter.html');
      expect(await readFile(join(src, 'counter.html'), 'utf8')).toBe('<output>{{ count.value }}</output>');
      await expectAsync(readFile(virtualPath, 'utf8')).toBeRejected();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects absolute and traversing source roots before modifying generated files', async () => {
    const { mkdtemp, readdir, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-root-validation-'));
    try {
      for (const invalid of ['', '.', '..', '../outside', '/tmp/source', 'C:\\source', '.angular/source', 'node_modules/x', 'projects/./src']) {
        await expectAsync(generateProject({ workspaceRoot: root, sourceRoot: invalid })).toBeRejectedWithError(/sourceRoot/);
      }
      // Nothing was created for any rejected root.
      expect(await readdir(root)).not.toContain('.angular');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recovers a tree abandoned by a crashed generation', async () => {
    const { mkdtemp, mkdir, rename, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-crash-recovery-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ templateUrl: './counter.html' })
        export class Counter { count = atom(1); }
      `);
      await writeFile(join(src, 'counter.html'), '<output>{{ count.value }}</output>');
      // Native value bindings are only adopted with resolver proof of a
      // genuine reactive source; the synthetic workspace must type `atom`.
      await writeFile(join(src, 'globals.d.ts'), [
        'declare module "@epikodelabs/streamix" {',
        '  export function atom<T>(value: T): { type: string; value: T; subscribe(cb: () => void): () => void };',
        '}',
      ].join('\n'));
      await generateProject({ workspaceRoot: root, sourceRoot });
      const before = await snapshotTree(join(root, '.angular'));
      // Simulate a crash between the backup and install renames: the live
      // tree is missing, the last good generation sits in an orphaned backup,
      // and a failed stage lingers beside it.
      const appDir = join(root, '.angular/.streamix/demo');
      await rename(join(appDir, 'src'), join(appDir, '.src-sx-backup-11111111-2222-3333-4444-555555555555'));
      await mkdir(join(appDir, '.src-sx-stage-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), { recursive: true });
      await writeFile(join(src, 'broken.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<p>one</p>' }) export class One { count = atom(1); }
        @Component({ template: '<p>two</p>' }) export class Two { count = atom(2); }
      `);
      await expectAsync(generateProject({ workspaceRoot: root, sourceRoot }))
        .toBeRejectedWithError(/multiple @Component classes/);
      // The sweep restored the backup into the live tree and cleaned the
      // abandoned stage before the failing pass ran.
      expect(await snapshotTree(join(root, '.angular'))).toEqual(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});


describe('Angular debug project generation', () => {
  it('instruments original source locations and removes instrumentation on a subsequent production pass', async () => {
    const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-debug-generation-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', moduleResolution: 'Node' }, include: ['src/**/*.ts'],
      }));
      const original = "import { atom as state } from '@epikodelabs/streamix';\nexport const count = state(0);\n";
      await writeFile(join(src, 'main.ts'), original);
      const generatedPath = join(root, '.angular/.streamix/demo/src/main.ts');
      await generateProject({ workspaceRoot: root, sourceRoot, introspection: true });
      const debug = await readFile(generatedPath, 'utf8');
      expect(debug).toContain('__streamixDebug(state(0),');
      expect(debug).toContain('"file":"projects/apps/demo/src/main.ts","line":2');
      expect(debug.indexOf('introspection/activate')).toBeLessThan(debug.indexOf('export const count'));
      expect(debug).toContain('__streamixMount();');
      await generateProject({ workspaceRoot: root, sourceRoot, introspection: false });
      expect(await readFile(generatedPath, 'utf8')).toBe(original);
      expect(await readFile(join(src, 'main.ts'), 'utf8')).toBe(original);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('instruments files that are not roots of the app tsconfig', async () => {
    const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-plain-generation-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', moduleResolution: 'Node' },
        files: ['src/main.ts'],
      }));
      await writeFile(join(src, 'main.ts'), `export const start = () => 'ok';\n`);
      const helper = `export class Counter {\n  private value = 0;\n  increment() { return ++this.value; }\n}\n`;
      await writeFile(join(src, 'helper.ts'), helper);
      await generateProject({ workspaceRoot: root, sourceRoot, introspection: true });
      expect(await readFile(join(root, '.angular/.streamix/demo/src/main.ts'), 'utf8')).toContain('introspection/activate');
      expect(await readFile(join(root, '.angular/.streamix/demo/src/helper.ts'), 'utf8')).toBe(helper);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('normalizes derived shorthand through debug wrappers', () => {
    const result = rewriteDerivedAtomReads(`
      import { atom, derived, __streamixDebug } from '@epikodelabs/streamix';
      const count = __streamixDebug(atom(1), {});
      const total = __streamixDebug(derived(() => count * 2), {});
    `);
    expect(result).toContain('count.value * 2');
  });

  it('leaves calls to an authored shadow of the debug helper alone', () => {
    const source = `
      import { atom, derived, __streamixDebug } from '@epikodelabs/streamix';
      function wrap(__streamixDebug: (value: unknown) => number) {
        const count = __streamixDebug(atom(1));
        return derived(() => count * 2);
      }
    `;
    expect(rewriteDerivedAtomReads(source)).toBe(source);
  });
});

describe('Angular diagnostic paths', () => {
  it('reports the same authored path for full and watch compilation errors', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject, regenerateAngularFile } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'sx-diagnostic-path-'));
    const sourceRoot = 'projects/apps/demo/src';
    try {
      const src = join(root, sourceRoot);
      await mkdir(src, { recursive: true });
      await writeFile(join(src, '..', 'tsconfig.app.json'), JSON.stringify({
        compilerOptions: { target: 'ES2022', experimentalDecorators: true, moduleResolution: 'Node' },
        include: ['src/**/*.ts'],
      }));
      await writeFile(join(src, 'broken.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<p>one</p>' }) export class One { count = atom(1); }
        @Component({ template: '<p>two</p>' }) export class Two { count = atom(2); }
      `);

      const capture = (promise: Promise<unknown>): Promise<Error> =>
        promise.then(() => { throw new Error('Expected regeneration to fail'); }, error => error as Error);
      const fullError = await capture(generateProject({ workspaceRoot: root, sourceRoot }));
      const watchError = await capture(regenerateAngularFile(root, sourceRoot, 'broken.ts'));

      const authored = '[streamix] broken.ts:';
      expect(fullError.message.startsWith(authored)).toBeTrue();
      expect(watchError.message.startsWith(authored)).toBeTrue();
      expect(watchError.message).toBe(fullError.message);
      expect(fullError.message).not.toContain('.angular/.streamix');
      expect(fullError.message).not.toContain(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('Angular builder watch recovery and work', () => {
  async function workspace(): Promise<{
    root: string;
    sourceRoot: string;
    source: string;
    generateProject: typeof import('./generate-project').generateProject;
    regenerateAngularFile: typeof import('./generate-project').regenerateAngularFile;
    rm: typeof import('node:fs/promises').rm;
  }> {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { generateProject, regenerateAngularFile } = await import('./generate-project');
    const root = await mkdtemp(join(tmpdir(), 'streamix-angular-watch-'));
    const sourceRoot = 'projects/apps/demo/src';
    const source = join(root, sourceRoot);
    await mkdir(source, { recursive: true });
    await writeFile(join(root, 'projects/apps/demo/tsconfig.app.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', experimentalDecorators: true }, include: ['src/**/*.ts'],
    }));
    await writeFile(join(source, 'globals.d.ts'), `
      declare module '@epikodelabs/streamix' {
        export function atom<T>(value: T): any;
      }
    `);
    await writeFile(join(source, 'counter.ts'), `
      import { atom } from '@epikodelabs/streamix';
      declare function Component(meta: object): ClassDecorator;
      @Component({ template: '<output>{{ count.value }}</output>' })
      export class Counter {
        count = atom(1);
      }
    `);
    return { root, sourceRoot, source, generateProject, regenerateAngularFile, rm };
  }

  it('installs the Angular reader when the template has no direct bindings', async () => {
    const { join } = await import('node:path');
    const { readFile, writeFile } = await import('node:fs/promises');
    const { root, sourceRoot, source, generateProject, rm } = await workspace();
    try {
      await writeFile(join(source, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function atom<T>(value: T): { type: 'atom'; value: T; subscribe(): void };
        }
      `);
      await writeFile(join(source, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '@if (show) { <p>{{ count | number }}</p> }' })
        export class Counter { count = atom(1); show = true; }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot });
      const emitted = await readFile(join(root, '.angular/.streamix/demo/src/counter.ts'), 'utf8');
      expect(emitted).toContain('this.__streamixRead(0, this.count) | number');
      expect(emitted).toContain('readonly __streamixRead = ɵinstallSxTemplateReader');
      expect(emitted).not.toContain('ɵinstallSxCompiledView');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('restores a backup-only tree when the next generation fails', async () => {
    const { randomUUID } = await import('node:crypto');
    const { readdir, readFile, rename, rm } = await import('node:fs/promises');
    const { basename, dirname, join } = await import('node:path');
    const { root, sourceRoot, source, generateProject } = await workspace();
    try {
      const output = join(root, '.angular/.streamix/demo/src');
      await generateProject({ workspaceRoot: root, sourceRoot });
      const before = await readFile(join(output, 'counter.ts'), 'utf8');

      const backup = join(dirname(output), `.${basename(output)}-sx-backup-${randomUUID()}`);
      await rename(output, backup);
      await (await import('node:fs/promises')).writeFile(join(source, 'broken.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<p>{{ a }}</p>' }) export class A { a = atom(1); }
        @Component({ template: '<p>{{ b }}</p>' }) export class B { b = atom(2); }
      `);

      await expectAsync(generateProject({ workspaceRoot: root, sourceRoot })).toBeRejected();
      expect(await readFile(join(output, 'counter.ts'), 'utf8')).toBe(before);
      expect((await readdir(dirname(output))).some(name => name.includes('-sx-backup-'))).toBeFalse();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not rewrite an unchanged TypeScript file during a watch cycle', async () => {
    const { join } = await import('node:path');
    const { stat, utimes, rm } = await import('node:fs/promises');
    const { root, sourceRoot, generateProject, regenerateAngularFile } = await workspace();
    try {
      await generateProject({ workspaceRoot: root, sourceRoot });
      const destination = join(root, '.angular/.streamix/demo/src/counter.ts');
      const past = new Date('2000-01-01T00:00:00Z');
      await utimes(destination, past, past);

      await regenerateAngularFile(root, sourceRoot, 'counter.ts');

      expect((await stat(destination)).mtimeMs).toBeLessThan(Date.parse('2001-01-01T00:00:00Z'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves the virtual tree when a referenced template is deleted and recovers on recreation', async () => {
    const { join } = await import('node:path');
    const { writeFile, readFile, rm } = await import('node:fs/promises');
    const { root, sourceRoot, source, generateProject, regenerateAngularFile } = await workspace();
    const template = join(source, 'counter.html');
    const output = join(root, '.angular/.streamix/demo/src');
    try {
      await writeFile(join(source, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function atom<T>(value: T): { type: 'atom'; value: T; subscribe(): void };
        }
      `);
      const component = join(source, 'counter.ts');
      const original = await readFile(component, 'utf8');
      await writeFile(component, original.replace("template: '<output>{{ count.value }}</output>'", "templateUrl: './counter.html'"));
      await writeFile(template, '<output>{{ count.value }}</output>');
      await generateProject({ workspaceRoot: root, sourceRoot });
      const originalVirtual = await readFile(join(output, 'counter.ts'), 'utf8');
      const originalTemplate = await readFile(join(output, 'counter.html'), 'utf8');

      await rm(template);
      await expectAsync(regenerateAngularFile(root, sourceRoot, 'counter.html'))
        .toBeRejectedWithError(/could not read templateUrl.*counter\.html/);
      expect(await readFile(join(output, 'counter.ts'), 'utf8')).toBe(originalVirtual);
      expect(await readFile(join(output, 'counter.html'), 'utf8')).toBe(originalTemplate);

      await writeFile(template, '<output>restored {{ count.value }}</output>');
      await regenerateAngularFile(root, sourceRoot, 'counter.html');
      expect(await readFile(join(output, 'counter.ts'), 'utf8')).toContain('restored');
      expect(await readFile(join(output, 'counter.html'), 'utf8')).toContain('restored');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('mirrors binary assets byte for byte during watch regeneration', async () => {
    const { join } = await import('node:path');
    const { writeFile, readFile, rm } = await import('node:fs/promises');
    const { root, sourceRoot, generateProject, regenerateAngularFile } = await workspace();
    try {
      const source = join(root, sourceRoot, 'pixel.png');
      await writeFile(source, Buffer.from([137, 80, 78, 71, 0]));
      await generateProject({ workspaceRoot: root, sourceRoot });
      const changed = Buffer.from([137, 80, 78, 71, 255, 0]);
      await writeFile(source, changed);
      await regenerateAngularFile(root, sourceRoot, 'pixel.png');
      expect(await readFile(join(root, '.angular/.streamix/demo/src/pixel.png'))).toEqual(changed);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses the checked atom value type to resolve source member collisions', async () => {
    const { join } = await import('node:path');
    const { writeFile, readFile, rm } = await import('node:fs/promises');
    const { root, sourceRoot, source, generateProject } = await workspace();
    try {
      await writeFile(join(source, 'globals.d.ts'), `
        declare module '@epikodelabs/streamix' {
          export function atom<T>(value: T): { type: 'atom'; value: T; subscribe(): void };
        }
      `);
      await writeFile(join(source, 'counter.ts'), `
        import { atom } from '@epikodelabs/streamix';
        declare function Component(meta: object): ClassDecorator;
        @Component({ template: '<output>{{ form.error }}</output>' })
        export class Counter { form = atom({ error: 'bad' }); }
      `);
      await generateProject({ workspaceRoot: root, sourceRoot });
      const emitted = await readFile(join(root, '.angular/.streamix/demo/src/counter.ts'), 'utf8');
      expect(emitted).toContain('ɵsxViewSource.read(ctx.form).error');
      expect(emitted).toContain('ɵinstallSxCompiledView');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
