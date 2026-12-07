import ts from 'typescript';
import { atom, derived } from '../../../src/lib/atoms/atom';
import { transformReactJsx } from '../../../react/compiler/src/compiler';
import { transformVueSfc } from '../../../vue/compiler/src/compiler';
import { rewriteDerivedAtomReads } from './generate-project';

const compilers = {
  Angular: rewriteDerivedAtomReads,
  React: (source: string) => {
    const result = transformReactJsx(source);
    expect(result.diagnostics).toEqual([]);
    return result.code;
  },
  Vue: (source: string) => {
    const result = transformVueSfc(`<script setup lang="ts">${source}</script><template>{{ summary }}</template>`);
    expect(result.diagnostics).toEqual([]);
    return result.code.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)![1];
  },
};

describe('atom logging in framework callbacks', () => {
  const fixtures = [
    ['React useEffect', 'React', 'react', 'useEffect', 'register(() => console.log((count), count.value, source()), []);'],
    ['Angular afterNextRender', 'Angular', '@angular/core', 'afterNextRender', 'register(() => console.log((count), count.value, source()));'],
    ['Angular effect', 'Angular', '@angular/core', 'effect', 'register(() => console.log((count), count.value, source()));'],
    ['Vue onMounted', 'Vue', 'vue', 'onMounted', 'register(() => console.log((count), count.value, source()));'],
    ['Vue watchEffect', 'Vue', 'vue', 'watchEffect', 'register(() => console.log((count), count.value, source()));'],
  ] as const;

  for (const [label, framework, moduleName, api, statement] of fixtures) {
    it(`reads at invocation in ${label}`, () => {
      const input = `
        import { atom } from '@epikodelabs/streamix';
        import { ${api} as register } from '${moduleName}';
        const count = atom(2);
        const source = () => count;
        function shadowed(register) { register(() => console.log(count)); }
        ${framework === 'React' ? `export function App() { ${statement} }` : statement}
      `;
      const output = compilers[framework](input);
      expect(output).toContain('console.log(count)');
      const js = ts.transpileModule(output, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }).outputText;
      const callbacks: (() => void)[] = [];
      const register = (callback: () => void, dependencies?: readonly unknown[]) => {
        expect(dependencies).toEqual(framework === 'React' ? [] : undefined);
        callbacks.push(callback);
      };
      const count = atom(2);
      const log = jasmine.createSpy('console.log');
      const imports = {
        [moduleName]: { [api]: register },
        '@epikodelabs/streamix': { atom: () => count },
        '@epikodelabs/streamix/vue': { useWritable: () => undefined },
      };
      const exports: { App?: () => void } = {};
      try {
        new Function('require', 'console', 'exports', js)((name: keyof typeof imports) => imports[name], { log }, exports);
        exports.App?.();
        expect(callbacks.length).toBe(1);
        count.set(7);
        expect(log).not.toHaveBeenCalled();
        callbacks[0]();
        expect(log).toHaveBeenCalledOnceWith(7, 7, count);
      } finally {
        count.dispose();
      }
    });
  }

  it('lowers imported reactive shorthand when the semantic program proves it', () => {
    const source = `
      import { derived } from '@epikodelabs/streamix';
      import { count } from './store';
      export const summary = derived(() => count * 3);
    `;
    expect(rewriteDerivedAtomReads(source, 'component.ts', new Set(['count'])))
      .toContain('count.value * 3');
    // Without semantic proof an ordinary import stays untouched.
    expect(rewriteDerivedAtomReads(source, 'component.ts')).toContain('count * 3');
  });

  it('reads atom fields through this in Angular callbacks', () => {
    const output = rewriteDerivedAtomReads(`
      import { atom } from '@epikodelabs/streamix';
      import * as ng from '@angular/core';
      class Counter {
        readonly count = atom(0);
        constructor() {
          ng.afterNextRender(() => console.log(this.count));
          ng.afterNextRender(console => console.log(this.count));
        }
      }
    `);
    expect(output).toContain('ng.afterNextRender(() => console.log(this.count.value));');
    expect(output).toContain('ng.afterNextRender(console => console.log(this.count));');
  });
});

// Execute the actual lowered declarations without framework bridge setup.
// This checks dependency tracking and updates, beyond printed output alone.
function execute(code: string): any {
  const file = ts.createSourceFile('lowered.ts', code, ts.ScriptTarget.Latest, true);
  const printer = ts.createPrinter();
  const statements = file.statements.filter(statement => ts.isVariableStatement(statement) &&
    statement.declarationList.declarations.every(declaration =>
      ts.isIdentifier(declaration.name) && !declaration.name.text.startsWith('__')));
  const body = statements.map(statement => printer.printNode(ts.EmitHint.Unspecified, statement, file)).join('\n');
  const javascript = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('atom', 'derived', `${javascript}\nreturn { count, enabled, summary };`)(atom, derived);
}

for (const [name, compile] of Object.entries(compilers)) {
  describe(`${name} atom lowering execution`, () => {
    it('lowers named formulas and aliases at their declaration without capturing a caller shadow', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const compute = () => ({ count, double: count * 2 });
        const alias = compute;
        const enabled = derived(compute);
        const summary = (() => {
          const count = 100;
          return derived(alias);
        })();
      `));
      try {
        expect(state.enabled.value).toEqual({ count: 2, double: 4 });
        expect(state.summary.value).toEqual({ count: 2, double: 4 });
        state.count.set(5);
        expect(state.enabled.value).toEqual({ count: 5, double: 10 });
        expect(state.summary.value).toEqual({ count: 5, double: 10 });
      } finally {
        state.summary.dispose();
        state.enabled.dispose();
        state.count.dispose();
      }
    });

    it('lowers arithmetic in a named formula also called directly', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const compute = () => (count) * 2 + 3 ** +count;
        const enabled = () => compute();
        const summary = derived(compute);
      `));
      try {
        expect(state.enabled()).toBe(13);
        expect(state.summary.value).toBe(13);
        state.count.set(3);
        expect(state.enabled()).toBe(33);
        expect(state.summary.value).toBe(33);
      } finally {
        state.summary.dispose();
        state.count.dispose();
      }
    });

    it('preserves atom readiness helpers and resolves known value field collisions', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom<number | undefined>();
        const enabled = atom({ hasValue: 'object field' });
        const summary = derived(() => {
          const display = count['valueOr'](0);
          return {
            display, cached: (count).peek(), ready: count.hasValue, field: enabled.hasValue,
            explicit: (count as typeof count)['safeValue'], disposed: count.disposed,
          };
        });
      `));
      try {
        expect(state.summary.value).toEqual({ display: 0, cached: undefined, ready: false, field: 'object field', explicit: undefined, disposed: false });
        state.count.set(undefined);
        expect(state.summary.value).toEqual({ display: undefined, cached: undefined, ready: true, field: 'object field', explicit: undefined, disposed: false });
        state.count.set(5);
        expect(state.summary.value).toEqual({ display: 5, cached: 5, ready: true, field: 'object field', explicit: 5, disposed: false });
      } finally {
        state.summary.dispose();
        state.count.dispose();
        state.enabled.dispose();
      }
    });

    it('resolves hoisted vars and class bindings without hiding genuine outer reads', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const enabled = atom(true);
        const summary = derived(() => {
          const hoisted = (() => { if (true) { var count = 7; } return count; })();
          const branch = (() => { switch (1) { case 1: const count = 3; return count; default: return 0; } })();
          const localClass = (() => { class count { static value = 4; } return count.value; })();
          const outer = (() => { function unrelated() { var count = 999; return count; } return count; })();
          return hoisted + branch + localClass + outer;
        });
      `));
      expect(state.summary.value).toBe(16);
      state.count.set(3);
      expect(state.summary.value).toBe(17);
      state.summary.dispose();
      state.count.dispose();
      state.enabled.dispose();
    });

    it('adopts let/var declarations and composed casts without changing runtime values', () => {
      const state = execute(compile(`
        import { atom, derived, type Writable } from '@epikodelabs/streamix';
        let count = ((atom(2)) as Writable<number>) satisfies Writable<number>;
        var enabled = (atom(true));
        const summary = (derived(() => enabled ? count * 2 : 0));
      `));
      expect(state.summary.value).toBe(4);
      state.count.set(3);
      expect(state.summary.value).toBe(6);
      state.summary.dispose();
      state.count.dispose();
      state.enabled.dispose();
    });

    it('keeps loop, catch, destructuring and switch shadows separate from outer atoms', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const enabled = atom(true);
        const summary = derived(() => {
          let sum = count;
          for (const { count } of [{count: 3}]) sum += count;
          for (const count in {a: 1}) sum += count.length;
          for (let count = 0; count < 2; count++) sum += count;
          try { throw {count: 4}; } catch ({count}) { sum += count; }
          switch (1) { case 1: const count = 5; sum += count; break; default: break; }
          switch (0) { default: const count = 6; sum += count; }
          return sum;
        });
      `));
      expect(state.summary.value).toBe(22);
      state.count.set(3);
      expect(state.summary.value).toBe(23);
      state.summary.dispose();
      state.count.dispose();
      state.enabled.dispose();
    });

    it('tracks chained formulas, templates, object members and conditional dependencies', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const enabled = atom(true);
        const profile = atom({ name: 'Ada' });
        const doubled = derived(() => count * 2);
        const summary = derived(() => ({
          doubled,
          label: enabled ? \`count is \${count}\` : profile.name,
        }));
      `));
      const seen: unknown[] = [];
      const unsubscribe = state.summary.subscribe((value: unknown) => seen.push(value));
      expect(state.summary.value).toEqual({ doubled: 4, label: 'count is 2' });
      state.count.set(3);
      expect(state.summary.value).toEqual({ doubled: 6, label: 'count is 3' });
      state.enabled.set(false);
      expect(state.summary.value).toEqual({ doubled: 6, label: 'Ada' });
      expect(seen.length).toBe(3);
      unsubscribe();
      state.summary.dispose();
    });

    it('keeps callable and method reader arguments as atom references', () => {
      const state = execute(compile(`
        import { atom, derived } from '@epikodelabs/streamix';
        const count = atom(2);
        const enabled = atom(true);
        const summary = derived(self => self(count) + self.read(count));
      `));
      expect(state.summary.value).toBe(4);
      state.count.set(5);
      expect(state.summary.value).toBe(10);
      state.summary.dispose();
    });
  });
}
