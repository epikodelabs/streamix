import ts from 'typescript';
import { injectIntrospectionActivation } from './introspection-activation';
import { instrumentStreamixSource } from './introspection-transform';

function transform(source: string, enabled = true): string {
  const declarations = `
    export interface Atom<T> { type: 'atom'; value: T; subscribe(fn?: (v:T)=>void): (() => void) & { readonly unsubscribed: boolean }; }
    export interface Source { type: 'source'; subscribe(fn?: (v: unknown) => void): () => void; }
    export declare function externalSource(): Source;
    export interface Operator { type: 'operator'; apply(source: unknown): unknown; }
    export declare function on(event: string): Atom<unknown>;
    export declare function interval(ms: number): Atom<number>;
    export declare function atom<T>(value: T): Atom<T>;
    export declare function derived<T>(fn: () => T): Atom<T>;
    export declare function flow(value: unknown): Atom<unknown>;
    export declare function pipe(value: unknown, ...ops: Operator[]): Atom<unknown>;
    export declare function map(fn: (value: number) => number): Operator;
    export declare function scope<T>(value: T): T & { type: 'scope'; apply(source: unknown): unknown };
    export declare function useStreamixLocal<T>(factory: () => T): T;
  `;
  const files = new Map([['/app.ts', source], ['/streamix.d.ts', declarations]]);
  const host: ts.CompilerHost = {
    getSourceFile: (path, version) => files.has(path) ? ts.createSourceFile(path, files.get(path)!, version, true) : undefined,
    getDefaultLibFileName: () => '', writeFile: () => {}, getCurrentDirectory: () => '/',
    getDirectories: () => [], fileExists: path => files.has(path), readFile: path => files.get(path),
    getCanonicalFileName: path => path, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    resolveModuleNames: names => names.map(() => ({ resolvedFileName: '/streamix.d.ts' })),
  };
  const program = ts.createProgram(['/app.ts'], { noLib: true }, host);
  return instrumentStreamixSource({ file: program.getSourceFile('/app.ts')!, checker: program.getTypeChecker(),
    sourcePath: 'projects/apps/app6/src/app.ts', enabled });
}

describe('Angular debug introspection transform', () => {
  it('keeps a React-owned callable scope classified as a scope', () => {
    const result = transform(`import { scope } from '@epikodelabs/streamix';
import { useStreamixLocal } from '@epikodelabs/streamix/react';
function DemoCard() { const output = useStreamixLocal(() => scope({ body: '' })); return output; }`);
    expect(result).toContain('"kind":"scope","name":"DemoCard.output"');
    expect(result).not.toContain('"kind":"operator","name":"DemoCard.output"');
  });
  it('resolves aliases and namespace imports while ignoring shadowed functions', () => {
    const source = `import { atom as state } from '@epikodelabs/streamix';
import * as sx from '@epikodelabs/streamix';
const count = state(0);
const other = sx.atom(1);
function local(state: (v: number) => number) { return state(2); }`;
    const result = transform(source);
    expect(result).toContain("import { __streamixDebug } from '@epikodelabs/streamix';");
    expect(result).toContain('__streamixDebug(state(0),');
    expect(result).toContain('__streamixDebug(sx.atom(1),');
    expect(result).toContain('return state(2);');
    expect(result).toContain('"name":"count"');
    expect(result).toContain('"line":3,"column":15');
  });
  it('ignores custom subscribe-shaped objects without a Streamix discriminator', () => {
    const source = `const plain = { subscribe() {} };
plain.subscribe();
const custom = { type: 'custom', subscribe() {} };
custom.subscribe();`;
    expect(transform(source)).toBe(source);
  });
  it('captures nested calls and scope member locations without changing their order', () => {
    const source = `import { scope, pipe, map, atom } from '@epikodelabs/streamix';
class App {
  model = scope({ count: 0, doubled: self => self.count * 2 });
  stream = pipe(atom(1), map(value => value * 2));
}`;
    const result = transform(source);
    expect(result).toContain('"name":"App.model.count"');
    expect(result).toContain('"name":"App.model.doubled"');
    expect(result).toContain('"kind":"derived"');
    expect(result).toContain('"line":3,"column":19');
    expect(result.indexOf('atom(1)')).toBeLessThan(result.indexOf('map(value'));
    expect(ts.createSourceFile('out.ts', result, ts.ScriptTarget.Latest, true).statements.length).toBe(3);
  });
  it('labels scope factory members and nested creation sites', () => {
    const source = `import { scope, atom } from '@epikodelabs/streamix';
const count = atom(0);
const model = scope(() => ({ count, nested: scope({ value: atom(1) }) }));`;
    const result = transform(source);
    expect(result).toContain('"name":"model.count"');
    expect(result).toContain('"name":"model.nested"');
    expect(result).toContain('"name":"model.nested.value"');
  });
  it('distinguishes event/timer sources, operators, and the resulting pipeline flow', () => {
    const source = `import { pipe, map, interval } from '@epikodelabs/streamix';
import { on } from '@epikodelabs/streamix/dom';
const viewport = pipe(on('viewportChange'), map(value => value));
const ticks = interval(1000);`;
    const result = transform(source);
    expect(result).toContain('"kind":"source","name":"on(\'viewportChange\')@');
    expect(result).toContain('"kind":"source","name":"ticks"');
    expect(result).toContain('"kind":"operator","name":"map@');
    expect(result).toContain('"kind":"flow","name":"viewport"');
  });
  it('separates component fields from method creation context and chained pipelines', () => {
    const source = `import { atom, pipe, map } from '@epikodelabs/streamix';
class App {
  viewport;
  animation;
  start() {
    this.viewport = pipe(atom(0), map(value => value)).subscribe();
    this.animation = pipe(atom(1), map(value => value)).subscribe();
    const local = atom(2);
    this.counter = atom(3);
  }
}`;
    const result = transform(source);
    expect(result).toContain('"kind":"subscription","name":"App.viewport","enclosing":"App.start","ownerClass":"App","field":"viewport"');
    expect(result).toContain('"kind":"subscription","name":"App.animation","enclosing":"App.start","ownerClass":"App","field":"animation"');
    expect(result).toContain('"kind":"flow","name":"App.pipe@');
    expect(result).not.toContain('"kind":"flow","name":"App.viewport"');
    expect(result).not.toContain('"name":"App.start.viewport"');
    expect(result).toContain('"name":"App.start.local"');
    expect(result).toContain('"name":"App.counter"');
    expect(result).toContain('__streamixSubscribe(__streamixDebug(pipe(');
    expect(ts.transpileModule(result, { reportDiagnostics: true }).diagnostics?.length).toBe(0);
  });
  it('leaves disabled builds byte-for-byte unchanged', () => {
    const source = `import { atom } from '@epikodelabs/streamix'; const count = atom(0);`;
    expect(transform(source, false)).toBe(source);
  });
  it('keeps factories, arguments, identity and thrown exceptions intact', () => {
    const source = `import { atom } from '@epikodelabs/streamix';
const value = atom(sideEffect());`;
    const result = transform(source).replace(/^import .*;\n/gm, '');
    const calls: string[] = [];
    const instance = {};
    const run = new Function('__streamixDebug', 'atom', 'sideEffect', result + '\nreturn value;');
    expect(run((v: unknown) => { calls.push('attach'); return v; }, () => { calls.push('factory'); return instance; },
      () => { calls.push('argument'); return 1; })).toBe(instance);
    expect(calls).toEqual(['argument', 'factory', 'attach']);
    expect(() => run(() => {}, () => { throw new Error('factory failed'); }, () => 1)).toThrowError('factory failed');
  });
});

describe('introspection entry activation', () => {
  it('preserves the entry prologue through both instrumentation passes', () => {
    const input = `#!/usr/bin/env node
'use client';
import { atom } from '@epikodelabs/streamix';
const __streamixDebug = 'authored';
const __streamixSubscribe = 'authored';
const value = atom(1);
value.subscribe();`;
    const instrumented = transform(input);
    expect(instrumented).toContain('import { __streamixDebug as __streamixDebug_, __streamixSubscribe as __streamixSubscribe_ }');
    expect(instrumented).toContain('__streamixDebug_(atom(1),');
    expect(instrumented).toContain('__streamixSubscribe_(value,');
    const code = injectIntrospectionActivation(instrumented, 'entry.ts');
    expect(code.startsWith("#!/usr/bin/env node\n'use client';\n")).toBeTrue();
    expect(code.indexOf('introspection/activate')).toBeLessThan(code.indexOf('__streamixDebug as'));
  });
  it('keeps a shebang and directives in place and chooses an unbound mount alias', () => {
    const entry = '#!/usr/bin/env node\n"use client";\nconst __streamixMount = 1;\nconst __streamixMount_ = 2;';
    const code = injectIntrospectionActivation(entry, 'entry.ts');
    expect(code.startsWith('#!/usr/bin/env node\n"use client";\n')).toBeTrue();
    expect(code).toContain('mountStreamixInspector as __streamixMount__');
    expect(code.trimEnd().endsWith('__streamixMount__();')).toBeTrue();
    expect(injectIntrospectionActivation(code, 'entry.ts')).toBe(code);
  });

  it('deduplicates an authored activation import and reuses the authored mount alias', () => {
    const entry = `import { mountStreamixInspector as mount } from "@epikodelabs/streamix/introspection"
import "@epikodelabs/streamix/introspection/activate"
bootstrap();`;
    const code = injectIntrospectionActivation(entry);
    expect(code.match(/introspection\/activate/g)?.length).toBe(1);
    expect(code.indexOf('introspection/activate')).toBeLessThan(code.indexOf('bootstrap'));
    expect(code.trimEnd().endsWith('mount();')).toBeTrue();
    expect(injectIntrospectionActivation(code)).toBe(code);
  });

  for (const [name, entry] of [
    ['React', 'import { mountStreamixInspector as mount } from "@epikodelabs/streamix/introspection";\nexport const unmount = mount();'],
    ['Vue', 'import * as inspector from "@epikodelabs/streamix/introspection";\nconst unmount = inspector.mountStreamixInspector();'],
    ['Angular', 'import { mountStreamixInspector as mount } from "@epikodelabs/streamix/introspection";\n(mount());'],
  ] as const) {
    it(`preserves the authored inspector mount in the ${name} entry`, () => {
      const code = injectIntrospectionActivation(entry);
      expect(code).toBe("import '@epikodelabs/streamix/introspection/activate';\n" + entry);
      expect(injectIntrospectionActivation(code)).toBe(code);
    });
  }

  it('ignores activation import text in comments', () => {
    const code = injectIntrospectionActivation("// import '@epikodelabs/streamix/introspection/activate';\nbootstrap();");
    const file = ts.createSourceFile('entry.ts', code, ts.ScriptTarget.Latest);
    expect(file.statements.filter(ts.isImportDeclaration).length).toBe(2);
  });
  it('uses a side-effect activation dependency before application imports', () => {
    const input = `import { createApp } from 'vue';\ncreateApp({}).mount('#app');`;
    const code = injectIntrospectionActivation(input);
    const file = ts.createSourceFile('main.ts', code, ts.ScriptTarget.Latest, true);
    const imports = file.statements.filter(ts.isImportDeclaration);
    expect((imports[0].moduleSpecifier as ts.StringLiteral).text).toBe('@epikodelabs/streamix/introspection/activate');
    expect(code).toContain('__streamixMount();');
    expect(injectIntrospectionActivation(code)).toBe(code);
  });
  it('instruments compatible sources and preserves optional subscribe short circuits', () => {
    const result = transform(`import { atom, externalSource } from '@epikodelabs/streamix';
const node = atom(1);
const maybe = atom(2);
node?.subscribe(() => {});
maybe.subscribe?.(() => {});
externalSource().subscribe(() => {});`);
    expect(result).toMatch(/__streamixSubscribe\(node,[^\n]*\)\?\.\(\(\) => \{\}\)/);
    expect(result).toMatch(/__streamixSubscribe\(maybe,[^\n]*\)\?\.\(\(\) => \{\}\)/);
    expect(result).toContain('__streamixSubscribe(__streamixDebug(externalSource(),');
    expect(result).toContain('"kind":"source","name":"externalSource@');
    const parsed = ts.createSourceFile('out.ts', result, ts.ScriptTarget.Latest, true) as ts.SourceFile & {
      readonly parseDiagnostics: readonly ts.Diagnostic[];
    };
    expect(parsed.parseDiagnostics.length).toBe(0);
  });
  it('does not emit metadata in disabled transforms', () => {
    const source = `import { atom } from '@epikodelabs/streamix';\nconst value = atom(1);`;
    expect(transform(source, false)).toBe(source);
  });

  it('wraps the entry code with activation before and mount after', () => {
    const code = injectIntrospectionActivation(`import { createApp } from 'vue';\ncreateApp({}).mount('#app');`);
    expect(code).toContain("import '@epikodelabs/streamix/introspection/activate';");
    expect(code.indexOf('introspection/activate')).toBeLessThan(code.indexOf('createApp'));
    expect(code.indexOf('createApp')).toBeLessThan(code.indexOf('__streamixMount();'));
    expect(injectIntrospectionActivation(code)).toBe(code);
  });
});
