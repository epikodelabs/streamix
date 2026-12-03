# Streamix Angular renderer benchmarks

The benchmark suite runs in a real browser and is deliberately claim-free.

The browser runner currently executes:

- `raw-dom/text.data`
- `sx/compiled-text`
- `sx/coalesced-100-writes`
- `sx/keyed-reorder-N`

The command starts Vite, runs the benchmarks in Playwright's headless
Chromium, prints the table, and shuts everything down.

```bash
npm run bench:angular
```

For the interactive page, where workloads tune via URL parameters and the
results also land in the browser console:

```bash
npm run bench:angular:serve
```

Open the printed URL. `browser-runner.ts` prints a console table and writes the
complete JSON result to the page and to `window.__streamixBenchmarkResults__`.

```text
?samples=11&warmup=4&scalar=100000&coalesced=10000&rows=1000&reorders=1000
```

The headless runner takes the same names as flags:

```bash
npm run bench:angular -- --samples=15 --rows=2000
```

Repeat runs vary with the machine's state — CPU boost, thermal, background
load — by up to 2× on these short loops; compare repeats from one sitting,
never single runs, and never across tabs or machines.

The headless runner waits for the page to publish its results. It uses the
same Chromium installation as the tests. Run `npm run test:install-browser` if
you need to install it, or set `CHROME_PATH` (or `CHROME_BIN`) to use a Chrome
or Chromium executable of your choice.

Comparative adapters belong behind the workload contract in
`external-adapter.ts`. Only compare implementations when they render identical
DOM, perform the same source mutations, use production builds, run in the same
browser/process, and include equivalent setup/destruction work.
