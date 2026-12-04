/** Incremental derived spike benchmark (issue #290). Run with node scripts/bench-incremental-derived.mjs. */
import { build } from 'esbuild';
const result = await build({
  stdin: { contents: `
import { atom, derived } from '../projects/libraries/streamix/src/lib/index';
import { incrementalDerived, RECOMPUTE } from '../projects/libraries/streamix/src/lib/atoms/incremental';

const size = 50000;
const writes = 5000;
const median = values => values.sort((a, b) => a - b)[values.length >> 1];
const items = Array.from({ length: size }, (_, index) => index % 97);
const initial = { items, delta: 0 };
const sum = values => values.reduce((total, value) => total + value, 0);

const strategy = {
  compute: state => sum(state.items),
  update(previous, previousInput, nextInput) {
    // Appends share the backing list and describe the new contribution.
    if (nextInput.items === previousInput.items) return previous + nextInput.delta;
    return RECOMPUTE;
  },
};

async function measure(read) {
  const source = atom(initial);
  const value = read(source);
  expectValue(value.value, sum(items));
  const samples = [];
  for (let run = 0; run < 9; run++) {
    const start = performance.now();
    for (let index = 0; index < writes; index++) {
      source.set({ items, delta: index % 97 });
      value.value;
    }
    if (run) samples.push(performance.now() - start);
  }
  source.dispose();
  value.dispose();
  return median(samples);
}

function expectValue(actual, expected) {
  if (actual !== expected) throw new Error('incremental value diverged: ' + actual + ' !== ' + expected);
}

const baseline = await measure(source => derived(() => sum(source.value.items)));
const incremental = await measure(
  source => incrementalDerived(() => source.value, strategy),
);

console.log('aggregate baseline (' + size + ' items): ' + baseline.toFixed(2) + ' ms / ' + writes + ' appends');
console.log('incremental aggregate: ' + incremental.toFixed(2) + ' ms (' + (baseline / incremental).toFixed(1) + 'x)');
`, resolveDir: import.meta.dirname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false,
  alias: {
    '@epikodelabs/streamix': new URL('../projects/libraries/streamix/src/lib/index.ts', import.meta.url).pathname.slice(1),
  },
});
await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
