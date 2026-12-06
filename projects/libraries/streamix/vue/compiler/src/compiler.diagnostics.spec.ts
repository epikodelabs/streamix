import { formatVueSfcDiagnostics, transformVueSfc } from './compiler';

const SCOPE_SCRIPT = `
  <script setup lang="ts">
  import { scope } from '@epikodelabs/streamix';
  const state = scope({ title: '' });
  </script>
`;

describe('Vue SFC compiler v-model native-attribute checks', () => {
  it('ignores bound type attributes', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input :type="inputType" v-model="state.title"></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain(':value="');
    expect(result.code).toContain('@input="state.set(');
  });

  it('ignores data-type attributes', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input data-type="number" v-model="state.title"></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('@input="state.set(');
  });

  it('ignores a type= substring inside another attribute value', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input title="type=number" v-model="state.title"></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('@input="state.set(');
  });

  it('still rejects non-text static input types', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input type="checkbox" v-model="state.title"></template>
    `);

    expect(result.diagnostics.some(item =>
      item.message.includes('cannot be compiled'),
    )).toBeTrue();
  });

  it('ignores a bound multiple attribute but rejects a static one', () => {
    const allowed = transformVueSfc(`${SCOPE_SCRIPT}
      <template><select :multiple="isMultiple" v-model="state.title"></select></template>
    `);
    expect(allowed.diagnostics).toEqual([]);
    expect(allowed.code).toContain('@change="state.set(');

    const rejected = transformVueSfc(`${SCOPE_SCRIPT}
      <template><select multiple v-model="state.title"></select></template>
    `);
    expect(rejected.diagnostics.some(item =>
      item.message.includes('cannot be compiled'),
    )).toBeTrue();
  });
});

describe('Vue SFC compiler diagnostic positions', () => {
  it('positions SFC parse errors from the Vue AST', () => {
    const source = '<template><div></template>';
    const result = transformVueSfc(source, 'Bad.vue');

    expect(result.diagnostics.length).toBe(1);
    expect(result.diagnostics[0].start).toBe(source.indexOf('<div>'));
    expect(formatVueSfcDiagnostics(source, 'Bad.vue', result.diagnostics))
      .toContain('Bad.vue:1:11');
  });

  it('points an unknown scope member at the offending expression', () => {
    const source = `${SCOPE_SCRIPT}
      <template><p>{{ state.missing }}</p></template>
    `;
    const result = transformVueSfc(source);
    const diagnostic = result.diagnostics.find(item => item.message.includes('state.missing'))!;

    expect(diagnostic).toBeDefined();
    expect(diagnostic.start).toBe(source.indexOf('state.missing'));
    expect(diagnostic.length).toBe('state.missing'.length);
  });

  it('points an unsupported scope write at the assignment', () => {
    const source = `
      <script setup lang="ts">
      import { scope } from '@epikodelabs/streamix';
      const state = scope({ profile: { name: '' } });
      </script>
      <template><button @click="state.profile = 'none'">Reset</button></template>
    `;
    const result = transformVueSfc(source);
    const diagnostic = result.diagnostics.find(item =>
      item.message.includes('nested scope'),
    )!;

    expect(diagnostic).toBeDefined();
    expect(diagnostic.start).toBe(source.indexOf('state.profile ='));
  });
});

describe('Vue SFC compiler v-model attribute overlaps', () => {
  it('rejects an authored @input alongside scope v-model', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input v-model="state.title" @input="onInput"></template>
    `);
    const diagnostic = result.diagnostics.find(item =>
      item.message.includes('cannot be combined') && item.message.includes('@input'),
    );

    expect(diagnostic).toBeDefined();
    expect((result.code.match(/@input/g) ?? []).length).toBe(1);
    expect(result.code).not.toContain('state.set(');
  });

  it('rejects an authored @change alongside a select scope v-model', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><select v-model="state.title" @change="onChange"></select></template>
    `);
    expect(result.diagnostics.some(item =>
      item.message.includes('cannot be combined') && item.message.includes('@change'),
    )).toBeTrue();
  });

  it('rejects an authored :value alongside scope v-model', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input :value="title" v-model="state.title"></template>
    `);
    expect(result.diagnostics.some(item =>
      item.message.includes('cannot be combined') && item.message.includes(':value'),
    )).toBeTrue();
    expect((result.code.match(/:value=/g) ?? []).length).toBe(1);
  });

  it('rejects v-bind:value and v-on:input variants too', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input v-bind:value="title" v-on:input="onInput" v-model="state.title"></template>
    `);
    expect(result.diagnostics.some(item =>
      item.message.includes('cannot be combined') && item.message.includes(':value'),
    )).toBeTrue();
  });

  it('rejects component model prop and update aliases alongside v-model', () => {
    for (const attribute of [
      ':modelValue', ':model-value', 'v-bind:model-value',
      '@update:modelValue', '@update:model-value', 'v-on:update:model-value',
    ]) {
      const result = transformVueSfc(`${SCOPE_SCRIPT}
        <template><Child v-model="state.title" ${attribute}="handler" /></template>
      `);
      expect(result.diagnostics.some(item => item.message.includes('cannot be combined')))
        .withContext(attribute).toBeTrue();
    }
  });

  it('still lowers v-model when no conflicting attribute is authored', () => {
    const result = transformVueSfc(`${SCOPE_SCRIPT}
      <template><input v-model="state.title" class="field"></template>
    `);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('@input="state.set(\'title\', $event.target.value)"');
  });
});

describe('Vue SFC compiler async derived formulas', () => {
  const sourceOf = (script: string) =>
    `<script setup lang="ts">\n${script}\n</script>\n<template><p>ready</p></template>`;
  const isAsyncFormula = (message: string): boolean =>
    message.includes('derived()') && message.includes('synchronously');

  it('rejects an async arrow formula with a positioned diagnostic', () => {
    const script = `
      import { atom, derived } from '@epikodelabs/streamix';
      const source = atom(1);
      const doubled = derived(async () => source * 2);
    `;
    const source = sourceOf(script);
    const result = transformVueSfc(source);
    const diagnostic = result.diagnostics.find(item => isAsyncFormula(item.message));

    expect(diagnostic).toBeDefined();
    expect(diagnostic!.start).toBe(source.indexOf('async () => source * 2'));
    expect(diagnostic!.length).toBe('async () => source * 2'.length);
    expect(formatVueSfcDiagnostics(source, 'Async.vue', [diagnostic!]))
      .toContain('Async.vue:');
  });

  it('rejects async function expressions and async generators', () => {
    const functionResult = transformVueSfc(sourceOf(`
      import { atom, derived } from '@epikodelabs/streamix';
      const source = atom(1);
      const value = derived(async function () { return source; });
    `));
    expect(functionResult.diagnostics.some(item => isAsyncFormula(item.message))).toBeTrue();

    const generatorResult = transformVueSfc(sourceOf(`
      import { atom, derived } from '@epikodelabs/streamix';
      const source = atom(1);
      const value = derived(async function* () { yield source; return source; });
    `));
    expect(generatorResult.diagnostics.some(item => isAsyncFormula(item.message))).toBeTrue();
  });

  it('rejects an asynchronous wrapped inline formula without a reactive declaration', () => {
    const source = sourceOf(`
      import { derived } from '@epikodelabs/streamix';
      derived(((async () => 2) as () => Promise<number>)!);
    `);
    const diagnostic = transformVueSfc(source).diagnostics.find(item => isAsyncFormula(item.message));
    expect(diagnostic?.start).toBe(source.indexOf('async () => 2'));
  });

  it('keeps synchronous and generator formulas supported', () => {
    const sync = transformVueSfc(sourceOf(`
      import { atom, derived, flow } from '@epikodelabs/streamix';
      const source = atom(1);
      const doubled = derived(() => source * 2);
      const generated = derived(function* () { yield source; return source; });
      const updates = flow(async function* () { yield 1; });
    `));
    expect(sync.diagnostics).toEqual([]);
    expect(sync.code).toContain('derived(() => source.value * 2)');
  });
});

describe('Vue SFC compiler named formulas and writes', () => {
  it('lowers lexically resolved local and namespace sources in inline formulas', () => {
    const result = transformVueSfc(`<script setup lang="ts">
      import * as sx from '@epikodelabs/streamix';
      import { atom, derived } from '@epikodelabs/streamix';
      const count = sx.atom(2);
      const doubled = sx.derived(() => count * 2);
      function local() { const value = atom(3); return derived(() => value * 2); }
      function shadow(sx) { const value = sx.atom(3); return sx.derived(() => value * 2); }
    </script><template><p>{{ doubled }}</p></template>`);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('sx.derived(() => count.value * 2)');
    expect(result.code).toContain('derived(() => value.value * 2)');
    expect(result.code).toContain('sx.derived(() => value * 2)');
    expect(result.code).toContain('useIterable(doubled');
  });

  it('diagnoses only unsafe statically resolved named formulas', () => {
    const result = transformVueSfc(`<script setup lang="ts">
      import { atom, derived } from '@epikodelabs/streamix';
      const count = atom(2);
      const multiply = () => count * 2;
      const alias = multiply;
      const capture = () => ({ count });
      async function load() { return 2; }
      function explicit() { return count.value; }
      function tracker(read) { return read(count); }
      function local() { const count = 5; return count * 2; }
      derived(alias);
      derived(capture);
      derived(load);
      derived(explicit);
      derived(tracker);
      derived(local);
      function shadow(load) { return derived(load); }
      function nestedSource() {
        const localCount = atom(3);
        const read = () => localCount * 2;
        return derived(read);
      }
      function explicitNestedSource() {
        const localCount = atom(3);
        const read = () => localCount.value * 2;
        return derived(read);
      }
      function nested() {
        const read = async () => 2;
        const alias = read;
        return derived(alias);
      }
      multiply();
      capture();
    </script><template><p>{{ count }}</p></template>`);
    expect(result.code).toContain('const multiply = () => count.value * 2;');
    expect(result.diagnostics.map(item => item.message)).toEqual([
      jasmine.stringMatching(/named derived\(\) formula must read count.value/),
      jasmine.stringMatching(/formulas must return synchronously/),
      jasmine.stringMatching(/formulas must return synchronously/),
    ]);
  });

  it('adopts wrapped declarations and diagnoses opaque literal member shapes explicitly', () => {
    const valid = transformVueSfc(`<script setup lang="ts">
      import { atom, scope, type Writable } from '@epikodelabs/streamix';
      let state = (scope({ ['x']: 1 }));
      const count = atom(0) satisfies Writable<number>;
    </script><template><p>{{ state.x + count }}</p></template>`);
    expect(valid.diagnostics).toEqual([]);
    expect(valid.bridgedScopes).toEqual({ state: ['x'] });
    expect(valid.code).toContain('__streamix_count');
    for (const members of ['get x() { return 1; }', '...base', '[key]: 1']) {
      const invalid = transformVueSfc(`<script setup lang="ts">
        import { scope } from '@epikodelabs/streamix';
        const base = { x: 1 };
        const key = 'x';
        const state = scope({ ${members} });
      </script><template><p>{{ state.x }}</p></template>`);
      expect(invalid.diagnostics[0]?.message).withContext(members)
        .toMatch(/cannot statically classify a scope spread, getter, or dynamic key/);
    }
  });

  it('rejects reassignment of adopted mutable bindings and preserves local shadows', () => {
    const result = transformVueSfc(`<script setup lang="ts">
      import { scope } from '@epikodelabs/streamix';
      let state = scope({ title: 'Ready' });
      function plain() { let state = 0; state++; }
      state = scope({ title: 'Replacement' });
    </script><template><p>{{ state.title }}</p></template>`);
    expect(result.diagnostics.map(item => item.message)).toEqual([
      jasmine.stringMatching(/Cannot reassign Streamix binding state after adoption/),
    ]);
  });

  it('rejects member mutations that cannot emit a reactive value', () => {
    for (const [template, diagnostic] of [
      ['<button @click="state.a.b = 1"/>', /holding an object/],
      ['<button @click="delete state.a"/>', /deletion/],
      ["<button @click=\"state['a'] = 1\"/>", /Unsupported dynamic scope access/],
      ['<button @click="delete form.name"/>', /mutate a member/],
      ['<button @click="delete result.name"/>', /mutate a member/],
      ['<button @click="form.value.name = 1"/>', /mutate a member/],
      ['<button @click="(form.value).name = 1"/>', /mutate a member/],
      ['<button @click="form!.value.name = 1"/>', /mutate a member/],
      ['<button @click="result.name = 1"/>', /mutate a member/],
      [`<input v-model="state['a']"/>`, /Unsupported v-model target/],
      ['<input v-model="(state.a)"/>', /Unsupported v-model target/],
    ] as const) {
      const result = transformVueSfc(`<script setup lang="ts">
        import { atom, derived, scope } from '@epikodelabs/streamix';
        const state = scope({ a: atom({ b: 0 }) });
        const form = atom({ name: 0 });
        const result = derived(() => ({ name: 0 }));
      </script><template>${template}</template>`);
      expect(result.diagnostics.map(item => item.message)).withContext(template)
        .toContain(jasmine.stringMatching(diagnostic));
    }
  });
});
