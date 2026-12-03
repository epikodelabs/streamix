import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
// Match the Playwright version installed by scripts/install-test-browser.mjs.
const { chromium } = createRequire(require.resolve('@epikodelabs/testify'))('playwright');
const BROWSER_TIMEOUT_MS = 180_000;

function findSystemBrowser() {
  const programFiles =
    process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
  const programFilesX86 =
    process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
  const localAppData = process.env['LOCALAPPDATA'] ?? '';

  const candidates =
    process.platform === 'win32'
      ? [
          join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
          ];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }

  const browserNames = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome'];
  const extension = process.platform === 'win32' ? '.exe' : '';
  const directories = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean);
  for (const name of browserNames) {
    const browser = directories
      .map(directory => resolve(directory, name + extension))
      .find(candidate => existsSync(candidate));
    if (browser) return browser;
  }
  return undefined;
}

async function launchBrowser() {
  const executablePath = process.env['CHROME_PATH'] || process.env['CHROME_BIN'];
  if (executablePath) {
    return { browser: await chromium.launch({ executablePath }), label: executablePath };
  }

  try {
    return { browser: await chromium.launch(), label: 'Playwright Chromium' };
  } catch (playwrightError) {
    const systemBrowser = findSystemBrowser();
    if (systemBrowser) {
      try {
        return { browser: await chromium.launch({ executablePath: systemBrowser }), label: systemBrowser };
      } catch (systemError) {
        throw new AggregateError([playwrightError, systemError], 'Could not start the benchmark browser.');
      }
    }
    throw new Error(
      'Could not start Playwright Chromium. Run npm run test:install-browser or set CHROME_PATH.',
      { cause: playwrightError },
    );
  }
}

async function readResults(page, url) {
  const pageFailure = new Promise((_resolve, reject) => {
    page.on('pageerror', reject);
    page.on('response', response => {
      const resource = response.request().resourceType();
      if (response.status() >= 400 && (resource === 'document' || resource === 'script')) {
        reject(new Error(`Benchmark resource failed to load (${response.status()}): ${response.url()}`));
      }
    });
  });

  const deadline = performance.now() + BROWSER_TIMEOUT_MS;
  const read = async () => {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: BROWSER_TIMEOUT_MS });
    const result = await page.waitForFunction(() => globalThis.__streamixBenchmarkResults__, undefined, {
      timeout: Math.max(1, deadline - performance.now()),
    });
    return result.jsonValue();
  };

  return Promise.race([pageFailure, read()]);
}

export async function runBrowserBenchmark({ root, query, alias }) {
  const server = await createServer({
    root,
    logLevel: 'warn',
    server: { host: '127.0.0.1', port: 0 },
    resolve: { alias },
  });

  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') {
      throw new Error('Vite did not report a port.');
    }

    const { browser, label } = await launchBrowser();
    try {
      console.log(`Driving ${label}`);
      console.log(`Serving ${root}`);
      console.log(`Workload ${query || '(defaults)'}\n`);

      const results = await readResults(
        await browser.newPage(),
        `http://127.0.0.1:${address.port}/${query}`,
      );
      if (results.error) {
        throw new Error(`The benchmark failed inside the page: ${results.error}`);
      }
      return results;
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}
