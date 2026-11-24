#!/usr/bin/env node
/** Runs the Angular renderer benchmarks once in headless Chromium. */
import { fileURLToPath } from 'node:url';
import { runBrowserBenchmark } from './run-browser-benchmark.mjs';

const BENCHMARKS_ROOT = fileURLToPath(
  new URL(
    '../projects/libraries/streamix/angular/benchmarks/',
    import.meta.url,
  ),
);
const WORKLOAD_PARAMS = new Set([
  'samples',
  'warmup',
  'scalar',
  'coalesced',
  'rows',
  'reorders',
]);

/** Turns `--samples=25` / `--samples 25` into the page's query string. */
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
  console.log(`Run at:  ${run.generatedAt}\n`);

  console.table(
    run.results.map(result => ({
      case: result.name,
      iterations: result.iterations,
      medianMs: Number(result.medianMs.toFixed(3)),
      opsPerSecond: Math.round(result.opsPerSecond),
    })),
  );
}

async function main() {
  const run = await runBrowserBenchmark({
    root: BENCHMARKS_ROOT,
    query: workloadQuery(process.argv.slice(2)),
    alias: [
      {
        find: '@epikodelabs/streamix/introspection',
        replacement: fileURLToPath(new URL('../projects/libraries/streamix/introspection/src/lib/index.ts', import.meta.url)),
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
