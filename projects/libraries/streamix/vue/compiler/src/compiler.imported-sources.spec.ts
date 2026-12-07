import { transformReactiveScript, transformVueSfc } from './compiler';

const imported = (name: string) => ({ importedReactiveNames: new Set([name]) });

describe('Vue compiler imported reactive sources', () => {
  it('lowers imported atom shorthand inside an SFC derived formula', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { derived } from '@epikodelabs/streamix';
      import { count } from './store';
      const summary = derived(() => count * 3);
      </script>
      <template>{{ summary }}</template>
    `, 'component.vue', imported('count'));

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('count.value * 3');
  });

  it('leaves imported shorthand untouched without semantic proof', () => {
    const result = transformVueSfc(`
      <script setup lang="ts">
      import { derived } from '@epikodelabs/streamix';
      import { count } from './store';
      const summary = derived(() => count * 3);
      </script>
      <template>{{ summary }}</template>
    `, 'component.vue');

    expect(result.code).toContain('count * 3');
    expect(result.code).not.toContain('count.value * 3');
  });

  it('lowers a standalone module with imported and local reactive sources', () => {
    const result = transformReactiveScript(`
      import { atom, derived } from '@epikodelabs/streamix';
      import { count } from './store';
      const local = atom(2);
      export const importedSummary = derived(() => count * 3);
      export const localSummary = derived(() => local * 3);
    `, imported('count'));

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('count.value * 3');
    expect(result.code).toContain('local.value * 3');
  });

  it('does not lower a shadowed local inside the imported formula', () => {
    const result = transformReactiveScript(`
      import { derived } from '@epikodelabs/streamix';
      import { count } from './store';
      export const summary = derived(() => {
        const count = 2;
        return count * 3;
      });
    `, imported('count'));

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain('const count = 2;');
    expect(result.code).toContain('return count * 3;');
    expect(result.code).not.toContain('count.value * 3');
  });
});
