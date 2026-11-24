import { refreshApplication, watchLibraries } from './watch-libraries';
import { createBuilder, type Target } from '@angular-devkit/architect';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { virtualApplicationPathOverrides } from '@epikodelabs/streamix/compiler';
import { join, relative, resolve } from 'node:path';

import { delegateOutputs } from './delegate-outputs';
import { generateProject, regenerateAngularFiles } from './generate-project';
import {
  buildDelegateOptions,
  resolveSourceRoot,
  shouldWatchSources,
  virtualRootOf,
  virtualTsconfigOf,
} from './options';

const SOURCE_WATCH_DEBOUNCE_MS = 50;

interface RegeneratorContext {
  readonly workspaceRoot: string;
  readonly logger: { warn(message: string): void; error(message: string): void };
}

/**
 * Watches the application source root and reports batched source-root-relative
 * paths (or null when the platform reports no names). Recursive watching is
 * preferred so components anywhere below the root trigger regeneration;
 * editors that save via rename would otherwise invalidate a direct file
 * watcher on Windows, so a thrown recursive watch falls back to one watch per
 * existing directory. Directories created after startup are not picked up
 * until the builder restarts. Events inside the debounce window coalesce, so
 * a burst of saves regenerates each changed file exactly once.
 */
function startSourceWatcher(
  context: RegeneratorContext,
  sourceRoot: string,
  onEvent: (paths: string[] | null) => void,
): { ready: Promise<void>; stop(): void } {
  const watchers: FSWatcher[] = [];
  const rootDirectory = join(context.workspaceRoot, sourceRoot);
  const pending = new Set<string>();
  let unknown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const schedule = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = unknown ? null : [...pending];
      pending.clear();
      unknown = false;
      if (!stopped) onEvent(paths !== null && paths.length > 0 ? paths : null);
    }, SOURCE_WATCH_DEBOUNCE_MS);
  };

  const handleEvent = (watchDirectory: string, filename: string | Buffer | null): void => {
    if (stopped) return;
    if (filename === null) {
      unknown = true;
      schedule();
      return;
    }
    const path = relative(rootDirectory, resolve(watchDirectory, String(filename))).replace(/\\/g, '/');
    if (path.startsWith('..') || path === '') return;
    pending.add(path);
    schedule();
  };

  const track = (watcher: FSWatcher): void => {
    if (stopped) {
      watcher.close();
      return;
    }

    // Watchers emit 'error' asynchronously (the watched directory being
    // renamed or deleted, permission loss); left unhandled it would crash the
    // dev-server process.
    watcher.on('error', (error: Error) => {
      context.logger.error(
        `Streamix rebuild hook stopped watching ${sourceRoot}: ${error.message}`,
      );
    });

    watchers.push(watcher);
  };

  const watchEachDirectory = async (rootDirectory: string): Promise<void> => {
    const directories = [rootDirectory];

    while (!stopped && directories.length > 0) {
      const directory = directories.pop() as string;
      let entries;

      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (entry.isDirectory()) {
          directories.push(join(directory, entry.name));
        }
      }

      try {
        track(watch(directory, (_event, filename) => handleEvent(directory, filename)));
      } catch (error) {
        context.logger.error(
          `Streamix rebuild hook could not watch ${directory}: ${String(error)}`,
        );
      }
    }
  };

  let ready = Promise.resolve();
  try {
    track(watch(rootDirectory, { recursive: true }, (_event, filename) => handleEvent(rootDirectory, filename)));
  } catch {
    // Some platforms cannot watch recursively; fall back to one watch per
    // existing directory. Directories created after startup are not picked up
    // until the builder restarts.
    context.logger.warn(
      `Streamix rebuild hook fell back to per-directory watching for ${sourceRoot}.`,
    );
    ready = watchEachDirectory(rootDirectory);
  }

  return {
    ready,
    stop() {
      stopped = true;
      clearTimeout(timer);

      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close();
        } catch (error) {
          context.logger.warn(`Streamix source watcher close failed for ${sourceRoot}: ${String(error)}`);
        }
      }
    },
  };
}

/**
 * Angular architect builder that compiles an application's components through
 * the Streamix virtual layer before delegating to the regular Angular
 * application build or dev server.
 */
const applicationBuilder = createBuilder(async function* (options, context) {
  const parts = String(options['delegateTarget'] ?? '').split(':').map(part => part.trim());
  const [project, target] = parts;

  if (parts.length !== 2 || !project || !target) {
    throw new Error('delegateTarget must be formatted as "project:target".');
  }

  const sourceRoot = resolveSourceRoot(options);
  const lowering = options['lowering'] !== false;
  const introspection = lowering && options['introspection'] === true;
  const delegateOptions = buildDelegateOptions(options);
  // Redirect both compiler roots into the generated tree. A consuming
  // workspace therefore never needs to add `.angular/.streamix` to its own
  // tsconfig or configure a file replacement by hand.
  const virtualRoot = virtualRootOf(sourceRoot);
  const delegate: Target = { project, target };
  if (context.target?.configuration !== undefined) {
    delegate.configuration = context.target.configuration;
  }
  const builderName = await context.getBuilderNameForTarget(delegate);
  const serving = builderName.endsWith(':dev-server') || target === 'serve' || target === 'dev-server';
  const configured = serving ? {} : await context.getTargetOptions(delegate);
  const virtualTsConfig = virtualTsconfigOf(sourceRoot);
  const tsConfigOption = delegateOptions['tsConfig'] ?? configured['tsConfig'];
  const tsConfig = typeof tsConfigOption === 'string' &&
    resolve(context.workspaceRoot, tsConfigOption) !== resolve(context.workspaceRoot, virtualTsConfig)
    ? tsConfigOption : undefined;
  const generate = () => generateProject({
    sourceRoot, introspection, lowering, tsConfig, workspaceRoot: context.workspaceRoot,
  });
  // Rebuild hook: re-run the generator when its source inputs change. The
  // delegate (dev-server or watch build) rebuilds on its own once the
  // regenerated virtual component is rewritten. A mid-edit save can fail
  // compilation; the queue keeps the previous virtual tree serving and
  // retries on the next change.
  const shouldWatch = shouldWatchSources(serving ? 'dev-server' : target, context.target?.target, delegateOptions['watch']);
  const incremental = lowering && tsConfig === undefined;
  const lifetime = new AbortController();
  const stops: Array<() => void> = [];
  const stop = () => {
    lifetime.abort();
    for (const stopWatcher of stops.splice(0).reverse()) {
      try {
        stopWatcher();
      } catch (error) {
        context.logger.warn(`Streamix watcher teardown failed: ${String(error)}`);
      }
    }
  };
  context.addTeardown(stop);
  try {
    // Queue rebuilds behind generation, including events received during watcher setup.
    // Register watchers synchronously below before this microtask reads their readiness.
    let watcherReady = Promise.resolve();
    const initialGeneration = Promise.resolve().then(() => watcherReady)
      .then(() => lifetime.signal.aborted ? undefined : generate());
    let rebuildQueue: Promise<void> = initialGeneration.then(() => undefined, () => undefined);
    if (shouldWatch) {
      stops.push(watchLibraries(context.workspaceRoot, sourceRoot, () => {
        rebuildQueue = rebuildQueue.then(async () => {
          if (!lifetime.signal.aborted) await refreshApplication(context.workspaceRoot, sourceRoot,
            (workspace, root, files) => incremental ? regenerateAngularFiles(workspace, root, files, introspection) : generate());
        }).catch(error => context.logger.warn(`Streamix library update failed: ${String(error)}`));
      }, message => context.logger.warn(message)));
      const sourceWatcher = startSourceWatcher(context, sourceRoot, paths => {
        rebuildQueue = rebuildQueue.then(async () => {
          if (lifetime.signal.aborted) return;
          if (incremental && paths && !paths.some(path => path.endsWith('.html'))) {
            await regenerateAngularFiles(context.workspaceRoot, sourceRoot, paths, introspection);
          } else {
            await generate();
          }
        }).catch(error => context.logger.warn(`Streamix Angular source update failed: ${String(error)}`));
      });
      stops.push(sourceWatcher.stop);
      watcherReady = sourceWatcher.ready;
    }

    await initialGeneration;
    if (lifetime.signal.aborted) return;

    if (!serving) {
      Object.assign(delegateOptions, virtualApplicationPathOverrides(
        configured, delegateOptions, sourceRoot, virtualRoot,
        path => existsSync(resolve(context.workspaceRoot, path)),
      ));
      delegateOptions['browser'] ??= configured['browser'] ?? `${virtualRoot}/main.ts`;
      delegateOptions['tsConfig'] = virtualTsConfig;
    }

    // `buildDelegateOptions` returns plain JSON values; architect types its
    // options map with a recursion this module deliberately does not import.
    const run = await context.scheduleTarget(
      delegate,
      delegateOptions as Parameters<typeof context.scheduleTarget>[1],
    );

    yield* delegateOutputs(run, lifetime.signal);
  } finally {
    stop();
  }
});

export { applicationBuilder };
export default applicationBuilder;
