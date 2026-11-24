import { refreshApplication, watchLibraries } from './watch-libraries';
import { createBuilder, type BuilderOutput, type Target } from '@angular-devkit/architect';
import { watch, type FSWatcher } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { Observable } from 'rxjs';
import { generateVueProject, regenerateVueFiles } from './generate-project';
import { shouldWatchSources } from './options';

interface ObservableLike<T> {
  subscribe(observer: {
    next(value: T): void;
    error(error: unknown): void;
    complete(): void;
  }): { unsubscribe(): void };
}

interface WatcherContext {
  readonly workspaceRoot: string;
  readonly logger: { warn(message: string): void; error(message: string): void };
}

const SOURCE_WATCH_DEBOUNCE_MS = 50;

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
  context: WatcherContext,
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
    // renamed or deleted, permission loss); left unhandled it would crash
    // the dev-server process.
    watcher.on('error', (error: Error) => {
      context.logger.error(`Streamix rebuild hook stopped watching ${sourceRoot}: ${error.message}`);
    });
    watchers.push(watcher);
  };

  const watchEachDirectory = async (root: string): Promise<void> => {
    const directories = [root];
    while (!stopped && directories.length > 0) {
      const directory = directories.pop() as string;
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) directories.push(join(directory, entry.name));
      }
      try {
        track(watch(directory, (_event, filename) => handleEvent(directory, filename)));
      } catch (error) {
        context.logger.error(`Streamix rebuild hook could not watch ${directory}: ${String(error)}`);
      }
    }
  };

  let ready = Promise.resolve();
  try {
    track(watch(rootDirectory, { recursive: true }, (_event, filename) => handleEvent(rootDirectory, filename)));
  } catch {
    context.logger.warn(`Streamix rebuild hook fell back to per-directory watching for ${sourceRoot}.`);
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
 * Mirrors the authored Vue tree into `.angular/.streamix`, transforms SFCs,
 * then delegates to a Vue-capable Architect target. The delegate owns actual
 * Vue bundling; this builder owns only Streamix's pre-compilation step.
 */
export const applicationBuilder = createBuilder((options, context) => new Observable<BuilderOutput>((subscriber) => {
  let stopped = false;
  let run: { stop(): Promise<void>; output: ObservableLike<BuilderOutput> } | undefined;
  let stopWatcher: (() => void) | undefined;
  let stopLibraries: (() => void) | undefined;
  let outputSubscription: { unsubscribe(): void } | undefined;

  const stopDelegate = async (delegate: NonNullable<typeof run>) => {
    try {
      await delegate.stop();
    } catch (error) {
      context.logger.warn(`Streamix delegate stop failed: ${String(error)}`);
    }
  };

  void (async () => {
    const parts = String(options['delegateTarget'] ?? '').split(':').map(part => part.trim());
    const [project, target] = parts;
    const sourceRoot = String(options['sourceRoot'] ?? '');
    const introspection = options['introspection'] === true;
    if (parts.length !== 2 || !project || !target) {
      subscriber.error(new Error('delegateTarget must be formatted as "project:target".'));
      return;
    }

    if (!sourceRoot) {
      subscriber.error(new Error('Streamix Vue builder requires sourceRoot.'));
      return;
    }

    try {
      // Queue rebuilds behind generation, including events received during watcher setup.
      // Register watchers synchronously below before this microtask reads their readiness.
      let watcherReady = Promise.resolve();
      const initialGeneration = Promise.resolve().then(() => watcherReady)
        .then(() => stopped ? undefined : generateVueProject(context.workspaceRoot, sourceRoot, introspection));
      let rebuildQueue: Promise<void> = initialGeneration.then(() => undefined, () => undefined);

      if (shouldWatchSources(target, context.target?.target, options['watch'])) {
        stopLibraries = watchLibraries(context.workspaceRoot, sourceRoot, () => {
          rebuildQueue = rebuildQueue.then(async () => {
            if (!stopped) await refreshApplication(context.workspaceRoot, sourceRoot,
              (workspace, root, files) => regenerateVueFiles(workspace, root, files, introspection));
          }).catch(error => context.logger.warn(`Streamix library update failed: ${String(error)}`));
        }, message => context.logger.warn(message));
        const sourceWatcher = startSourceWatcher(context, sourceRoot, paths => {
          rebuildQueue = rebuildQueue.then(async () => {
            if (stopped) return;
            if (paths) {
              await regenerateVueFiles(context.workspaceRoot, sourceRoot, paths, introspection);
            } else {
              await generateVueProject(context.workspaceRoot, sourceRoot, introspection);
            }
          }).catch(error => context.logger.warn(`Streamix Vue source update failed: ${String(error)}`));
        });
        stopWatcher = sourceWatcher.stop;
        watcherReady = sourceWatcher.ready;
      }

      await initialGeneration;
      if (stopped) return;

      const delegate: Target = { project, target };
      if (context.target?.configuration !== undefined) {
        delegate.configuration = context.target.configuration;
      }
      const builderName = await context.getBuilderNameForTarget(delegate);
      if (stopped) return;
      const scheduledRun = await context.scheduleTarget(
        delegate,
        builderName === '@epikodelabs/streamix/vue/builder:vite' ? { sourceRoot } : undefined,
      ) as NonNullable<typeof run>;
      run = scheduledRun;
      if (stopped) {
        await stopDelegate(scheduledRun);
        return;
      }

      outputSubscription = scheduledRun.output.subscribe({
        next(output) { subscriber.next(output); },
        error(error) { subscriber.error(error); },
        complete() { subscriber.complete(); },
      });
    } catch (error) {
      subscriber.error(error);
    }
  })();

  return () => {
    stopped = true;
    for (const stop of [stopLibraries, stopWatcher]) {
      try {
        stop?.();
      } catch (error) {
        context.logger.warn(`Streamix watcher teardown failed: ${String(error)}`);
      }
    }
    try {
      outputSubscription?.unsubscribe();
    } catch (error) {
      context.logger.warn(`Streamix delegate unsubscribe failed: ${String(error)}`);
    } finally {
      if (run) void stopDelegate(run);
    }
  };
}));
