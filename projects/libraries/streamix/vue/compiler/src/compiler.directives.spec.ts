import { transformVueSfc } from './compiler';

function bridge(scope: string, path: string): string {
  const encode = (value: string): string =>
    [...value].map(char => char.codePointAt(0)!.toString(16).padStart(6, '0')).join('');
  return `__streamix_${encode(scope)}_${encode(path)}`;
}

describe('Vue SFC compiler directive scanning', () => {
  it('rewrites only Vue expressions and decodes HTML entities before finding reads', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { atom, scope } from '@epikodelabs/streamix';
      const count = atom(0);
      const state = scope({ title: 'Ready' });
      </script>
      <template>
        <p title="{{ count }}" :title="String(&quot;count&quot;) + String(&#39;count&#39;)">{{ c&#111;unt &lt; 2 }}</p>
        <p v-pre :title="count">{{ count }}<i v-model="state.title"/></p>
        <pre>Use :title="count" to bind</pre>
        <!-- {{ state.missing }} -->
        <p :title="'{{ count }}'">Literal</p>
      </template>
    `);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('title="{{ count }}" :title="String(&quot;count&quot;) + String(&#39;count&#39;)"');
    expect(result.code).toContain('{{ __streamix_count &lt; 2 }}');
    expect(result.code).toContain('<p v-pre :title="count">{{ count }}<i v-model="state.title"/>');
    expect(result.code).toContain('<pre>Use :title="count" to bind</pre>');
    expect(result.code).toContain('<!-- {{ state.missing }} -->');
    expect(result.code).toContain(`:title="'{{ count }}'"`);
  });

  it('uses Vue component models for PascalCase tags and the native model for textarea', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { scope } from '@epikodelabs/streamix';
      const state = scope({ title: 'Ready' });
      </script>
      <template><Input v-model="state.title"/><Select v-model="state.title"/><textarea v-model="state.title"/></template>
    `);
    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain(`<Input :modelValue="${bridge('state', 'title')}" @update:modelValue="state.set('title', $event)"`);
    expect(result.code).toContain(`<Select :modelValue="${bridge('state', 'title')}" @update:modelValue="state.set('title', $event)"`);
    expect(result.code).toContain(`<textarea :value="${bridge('state', 'title')}" @input="state.set('title', $event.target.value)"`);
  });

  it('scans v-memo expressions', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { atom } from '@epikodelabs/streamix';
      const count = atom(0);
      </script>
      <template><p v-memo="[count]">{{ count }}</p></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('v-memo="[__streamix_count]"');
  });

  it('scans argument-less custom directive expressions', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { atom } from '@epikodelabs/streamix';
      const count = atom(0);
      </script>
      <template><div v-tooltip="count"></div></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('v-tooltip="__streamix_count"');
  });

  it('scans custom directive arguments and modifiers with scope members', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { scope } from '@epikodelabs/streamix';
      const state = scope({ title: 'Ready' });
      </script>
      <template><div v-tooltip:top.foo="state.title"></div></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain(
      `v-tooltip:top.foo="${bridge('state', 'title')}"`,
    );
  });

  it('expands same-name shorthand bindings for reactive bindings', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { atom } from '@epikodelabs/streamix';
      const count = atom(0);
      const title = atom('Ready');
      </script>
      <template><Counter :count v-bind:title id="fixed" /></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain(':count="__streamix_count"');
    expect(result.code).toContain('v-bind:title="__streamix_title"');
    expect(result.code).toContain('id="fixed"');
  });

  it('leaves same-name shorthand on plain state untouched', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { atom } from '@epikodelabs/streamix';
      const count = atom(0);
      </script>
      <template><Counter :plain :count /></template>
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain(':plain');
    expect(result.code).toContain(':count="__streamix_count"');
  });
});
