/** Demand-aware derived microbenchmark. Run with node scripts/bench-demand-derived.mjs. */
import { build } from 'esbuild';
const result = await build({
  stdin: { contents: `
import { atom, derived } from '../projects/libraries/streamix/src/lib/index';
import { internalRuntime } from '../projects/libraries/streamix/src/lib/runtime/runtime';
const writes = 2000;
const chainLength = 100;
const median = values => values.sort((a, b) => a - b)[values.length >> 1];

async function measure(buildGraph) {
  const samples = [];
  for (let run = 0; run < 9; run++) {
    const graph = buildGraph();
    graph.warmup();
    const start = performance.now();
    for (let i = 0; i < writes; i++) graph.write(i);
    const elapsed = performance.now() - start;
    graph.dispose();
    if (run) samples.push(elapsed);
  }
  return median(samples);
}

// Fully demanded chain: every node is needed by the subscribed tail.
const demanded = await measure(() => {
  const source = atom(0);
  let tail = derived(() => source.value);
  for (let i = 1; i < chainLength; i++) {
    const previous = tail;
    tail = derived(() => previous.value + 1);
  }
  const stop = tail.subscribe(() => {});
  return {
    warmup() { for (let i = 0; i < 20; i++) source.set(i); },
    write(value) { source.set(value); },
    dispose() { stop(); tail.dispose(); source.dispose(); },
  };
});

// Abandoned subgraph: the same chain is evaluated once, then never read again.
const abandoned = await measure(() => {
  const source = atom(0);
  let evaluations = 0;
  let tail = derived(() => { evaluations++; return source.value; });
  for (let i = 1; i < chainLength; i++) {
    const previous = tail;
    tail = derived(() => { evaluations++; return previous.value + 1; });
  }
  tail.value;
  return {
    warmup() { for (let i = 0; i < 20; i++) source.set(i); },
    write(value) { source.set(value); },
    dispose() { tail.dispose(); source.dispose(); },
  };
});

// The eager reference: pretend every node is demanded, matching the previous
// scheduler path. The ratio shows the bookkeeping cost on a fully used graph.
const hasDemand = internalRuntime.hasDemand;
internalRuntime.hasDemand = () => true;
const baseline = await measure(() => {
  const source = atom(0);
  let tail = derived(() => source.value);
  for (let i = 1; i < chainLength; i++) {
    const previous = tail;
    tail = derived(() => previous.value + 1);
  }
  const stop = tail.subscribe(() => {});
  return {
    warmup() { for (let i = 0; i < 20; i++) source.set(i); },
    write(value) { source.set(value); },
    dispose() { stop(); tail.dispose(); source.dispose(); },
  };
});
internalRuntime.hasDemand = hasDemand;

console.log('demanded chain (' + chainLength + ' nodes): ' + demanded.toFixed(2) + ' ms / ' + writes + ' writes');
console.log('eager baseline (' + chainLength + ' nodes): ' + baseline.toFixed(2) + ' ms / ' + writes + ' writes');
console.log('demand bookkeeping overhead: ' + ((demanded / baseline - 1) * 100).toFixed(1) + '%');
console.log('abandoned chain (' + chainLength + ' nodes): ' + abandoned.toFixed(2) + ' ms / ' + writes + ' writes');
`, resolveDir: import.meta.dirname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false,
  alias: {
    '@epikodelabs/streamix': new URL('../projects/libraries/streamix/src/lib/index.ts', import.meta.url).pathname.slice(1),
  },
});
await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
