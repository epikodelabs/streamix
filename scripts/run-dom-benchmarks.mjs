#!/usr/bin/env node
/** Runs the DOM intersection-source benchmarks once in headless Chromium. */
import { fileURLToPath } from 'node:url';
import { runBrowserBenchmark } from './run-browser-benchmark.mjs';

const BENCHMARKS_ROOT = fileURLToPath(
  new URL(
    '../projects/libraries/streamix/dom/benchmarks/',
    import.meta.url,
  ),
);
const WORKLOAD_PARAMS = new Set([
  'targets',
  'batches',
  'nodesPerBatch',
  'samples',
]);

/** Turns `--targets=500` / `--targets 500` into the page's query string. */
function workloadQuery(argv) {
  const params = new URLSearchParams();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (!argument.startsWith('--')) {
      throw new Error(`Unexpected argument "${argument}".`);
    }

    const [name, inlineValue] = argument.slice(2).split('=');

    if (!WORKLOAD_PARAMS.has(name)) {
      throw new Error(
        `Unknown option "--${name}". Valid: ` +
          `${[...WORKLOAD_PARAMS].map(param => `--${param}`).join(', ')}.`,
      );
    }

    const value = inlineValue ?? argv[(index += 1)];

    if (value === undefined || !/^\d+$/.test(value)) {
      throw new Error(`"--${name}" needs a whole number.`);
    }

    params.set(name, value);
  }

  const query = params.toString();

  return query ? `?${query}` : '';
}

function printTable(run) {
  console.log(`Browser: ${run.userAgent}`);
  console.log(`Run at:  ${run.generatedAt}`);
  console.log(
    `Workload: ${run.params.targets} targets, ${run.params.batches} ` +
      `batches x ${run.params.nodesPerBatch} nodes, ` +
      `${run.params.samples} samples\n`,
  );

  console.table(
    run.results.map(result => ({
      case: result.name,
      medianMs: Number(result.medianMs.toFixed(3)),
      notes: result.notes,
    })),
  );
}

async function main() {
  const run = await runBrowserBenchmark({
    root: BENCHMARKS_ROOT,
    query: workloadQuery(process.argv.slice(2)),
    alias: [
      {
        find: '@epikodelabs/streamix/dom',
        replacement: fileURLToPath(new URL('../projects/libraries/streamix/dom/src/lib/index.ts', import.meta.url)),
      },
      {
        find: '@epikodelabs/streamix',
        replacement: fileURLToPath(new URL('../projects/libraries/streamix/src/lib/index.ts', import.meta.url)),
      },
    ],
  });

  printTable(run);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
