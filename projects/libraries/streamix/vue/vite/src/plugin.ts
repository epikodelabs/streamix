import { existsSync } from 'node:fs';
import type { Plugin } from 'vite';
import { basename, dirname } from 'node:path';
import ts from 'typescript';
import { parse as parseSfc } from '@vue/compiler-sfc';
import {
  streamixPathKey,
  collectImportedReactiveSources,
  composeStreamixSourceMaps,
  createStreamixProgram,
  createTokenSourceMap,
  findStreamixProgramConfig,
  injectIntrospectionActivation,
  instrumentStreamixSource,
} from '@epikodelabs/streamix/compiler';
import {
  transformReactiveScript,
  transformVueSfc,
  formatVueSfcDiagnostics,
} from '@epikodelabs/streamix/vue/compiler';

export interface StreamixVueViteOptions {
  /** Optional filter for SFC module ids; node_modules is always excluded. */
  readonly include?: (id: string) => boolean;
  /**
   * Builds the app with the inspector, mirroring the Angular builder's flag:
   * factory calls in SFC scripts and TS modules register with `__streamixDebug`
   * and the entry gets first-import activation/`__streamixMount()`. Off (default) —
   * completely without.
   */
  readonly introspection?: boolean;
}

const ENTRY_NAMES = ['main.tsx', 'main.jsx', 'main.ts', 'main.js', 'index.tsx', 'index.jsx', 'index.ts', 'index.js'];

/** A derived formula can consume a source imported from another module. */
const DERIVED_CALL = /\bderived\s*\(/;
const NON_STREAMIX_IMPORT = /\bfrom\s+['"](?!@epikodelabs\/streamix(?:\/|['"]))[^'"]+['"]/;

function importedReactiveNamesIn(program: ts.Program, fileName: string): ReadonlySet<string> {
  const sourceFile = program.getSourceFile(fileName);
  return sourceFile
    ? collectImportedReactiveSources(sourceFile, program.getTypeChecker())
    : new Set();
}

/**
 * Semantic program over the authored tree, with one virtual `<name>.vue.ts`
 * overlay per instrumented SFC script. Solution-style configs (`files: []` +
 * references) fall back to the Vite workspace config.
 */
function instrumentProgramFor(
  programs: Map<string, ts.Program>,
  fileName: string,
  source: string,
  virtualScripts: ReadonlyMap<string, string>,
): ts.Program {
  // A solution-style app tsconfig (`files: []` + references) leaves the
  // checker with no roots; the shared resolver falls back to the Vite
  // workspace config so instrumentation never queries unloaded nodes.
  const config = findStreamixProgramConfig(dirname(fileName), process.cwd());
  const key = config.configPath ?? `standalone:${fileName}`;
  const cached = programs.get(key);
  // A Vite transform may receive an in-memory HMR edit not written to disk.
  // Never silently discard semantic analysis because its TS SourceFile is stale.
  if (cached?.getSourceFile(fileName)?.text === source) return cached;
  const overlays = new Map(virtualScripts);
  overlays.set(fileName, source);
  const program = createStreamixProgram(config, overlays, cached);
  programs.set(key, program);
  return program;
}

/**
 * Native Vite host for the Streamix Vue compiler. Put this plugin before the
 * Vue plugin so Streamix transforms authored SFCs and the Vue compiler sees
 * the bridged bindings.
 *
 * Raw atoms, deriveds, flows, and scopes declared in `<script setup>` are
 * adopted automatically: templates read and write them as ordinary Vue state
 * while Streamix stays the single owner of the values.
 *
 * Source maps preserve authored locations, and intentionally leave generated
 * bridge declarations and imports unmapped. Vite composes this map with Vue's.
 */
export function sxVue(options: StreamixVueViteOptions = {}): Plugin {
  // One semantic program per resolved tsconfig, reused across transforms and
  // invalidated by watchChange — mirroring the React Vite plugin's cache.
  const programs = new Map<string, ts.Program>();
  const instrumentProgram = (
    fileName: string,
    source: string,
    virtualScripts: ReadonlyMap<string, string>,
  ): ts.Program => instrumentProgramFor(programs, fileName, source, virtualScripts);

  /** Instrument one SFC: its script block registers through __streamixDebug. */
  const instrumentSfc = (source: string, fileName: string): string => {
    const parsed = parseSfc(source, { filename: fileName });
    const script = parsed.descriptor.scriptSetup ?? parsed.descriptor.script;
    if (!script) return source;
    const virtualName = fileName.replace(/\.vue$/i, '.vue.ts');
    const program = instrumentProgram(virtualName, script.content, new Map([[virtualName, script.content]]));
    const sourceFile = program.getSourceFile(virtualName);
    if (!sourceFile) return source;
    const instrumented = instrumentStreamixSource({ file: sourceFile, checker: program.getTypeChecker(),
      sourcePath: fileName, enabled: true });
    if (instrumented === script.content) return source;
    const start = script.loc.start.offset;
    return source.slice(0, start) + instrumented + source.slice(start + script.content.length);
  };

  return {
    name: 'streamix-vue',
    enforce: 'pre',
    // An introspection build must activate the inspector even outside the dev
    // server, where Vite would otherwise leave import.meta.env.DEV false.
    config: () => options.introspection
      ? { define: { 'import.meta.env.DEV': 'true' } }
      : undefined,
    transform(source, id) {
      const fileName = sourceFileName(id);
      const authored = source;

      if (fileName.replace(/\\/g, '/').includes('/node_modules/')) {
        return null;
      }

      if (options.include && !options.include(fileName)) {
        return null;
      }

      if (options.introspection && /\.vue$/i.test(fileName)) {
        // Registration before the SFC transform (compiler ordering): the Vue
        // compiler adopts the instrumented script, seeing through __streamixDebug.
        source = instrumentSfc(source, fileName);
      }

      if (options.introspection && /\.[jt]sx?$/i.test(fileName) && !/\.(?:d|spec|test)\.[jt]sx?$/i.test(fileName)) {
        // TS modules and the entry: register factories, and activate the
        // inspector from the entry module.
        const program = instrumentProgram(fileName, source, new Map());
        const sourceFile = program.getSourceFile(fileName);
        if (sourceFile) {
          const instrumented = instrumentStreamixSource({ file: sourceFile, checker: program.getTypeChecker(),
            sourcePath: fileName, enabled: true });
          const code = ENTRY_NAMES.includes(basename(fileName).toLowerCase())
            ? injectIntrospectionActivation(instrumented, fileName) : instrumented;
          if (code === source) return null;
          if (instrumented === source || code === instrumented) {
            return { code, map: createTokenSourceMap(source, code, fileName) };
          }
          return { code, map: composeStreamixSourceMaps([
            createTokenSourceMap(instrumented, code, fileName),
            createTokenSourceMap(source, instrumented, fileName),
          ]) };
        }
        return null;
      }

      // Plain authored modules can own reactive formulas too. Lower only when
      // a formula may read an imported source; local-only modules are left to
      // the SFC compiler or the authored code.
      if (/\.(?:[cm]?ts|[cm]?js)$/i.test(fileName) &&
          !/\.(?:d|spec|test)\.[cm]?[jt]s$/i.test(fileName)) {
        if (!DERIVED_CALL.test(source) || !NON_STREAMIX_IMPORT.test(source)) return null;
        const program = instrumentProgram(fileName, source, new Map());
        const result = transformReactiveScript(source, {
          importedReactiveNames: importedReactiveNamesIn(program, fileName),
        });
        for (const warning of result.diagnostics.filter(item => item.category === 'warning')) {
          this.warn(formatVueSfcDiagnostics(source, fileName, [warning]));
        }
        const errors = result.diagnostics.filter(diagnostic => diagnostic.category === 'error');
        if (errors.length > 0) {
          this.error(formatVueSfcDiagnostics(source, fileName, errors));
        }
        if (result.code === source) return null;
        return { code: result.code, map: createTokenSourceMap(source, result.code, fileName) };
      }

      if (!fileName.endsWith('.vue')) {
        return null;
      }

      // Detect `<script setup>` through the SFC parser: a `>` inside an
      // earlier attribute value (`generic="T extends Array<string>"`) makes a
      // raw-tag regex miss the block and silently skip compilation.
      let hasSetupAndTemplate = false;
      let importedReactiveNames: ReadonlySet<string> | undefined;
      let descriptor: ReturnType<typeof parseSfc>['descriptor'] | undefined;
      try {
        descriptor = parseSfc(source, { filename: fileName }).descriptor;
      } catch {
        // A malformed SFC is surfaced by Vue's own compiler plugin.
      }
      if (descriptor) {
        const setup = descriptor.scriptSetup;
        hasSetupAndTemplate = !!setup && !!descriptor.template;
        // Semantic analysis errors (for example a malformed tsconfig) must
        // surface instead of silently skipping the SFC transform.
        if (setup && hasSetupAndTemplate &&
            DERIVED_CALL.test(setup.content) && NON_STREAMIX_IMPORT.test(setup.content)) {
          const virtualName = fileName.replace(/\.vue$/i, '.vue.ts');
          const program = instrumentProgram(
            virtualName,
            setup.content,
            new Map([[virtualName, setup.content]]),
          );
          importedReactiveNames = importedReactiveNamesIn(program, virtualName);
        }
      }
      const result = hasSetupAndTemplate
        ? transformVueSfc(source, fileName, { importedReactiveNames })
        : undefined;

      for (const warning of result?.diagnostics.filter(item => item.category === 'warning') ?? []) {
        this.warn(formatVueSfcDiagnostics(source, fileName, [warning]));
      }

      const errors = result?.diagnostics.filter(diagnostic => diagnostic.category === 'error') ?? [];

      if (errors.length > 0) {
        this.error(formatVueSfcDiagnostics(source, fileName, errors));
      }

      const code = result?.code ?? source;
      if (code === authored) return null;
      if (source === authored) return { code, map: result?.sourceMap ?? null };
      const instrumentedMap = createTokenSourceMap(authored, source, fileName);
      return { code, map: result?.sourceMap
        ? composeStreamixSourceMaps([result.sourceMap, instrumentedMap])
        : instrumentedMap };
    },
    watchChange(id, change) {
      const fileName = sourceFileName(id);
      // Config and package edits can change options or module resolution for
      // every project, not only the one that lists the file.
      if (/\.json$/i.test(fileName)) {
        programs.clear();
        return;
      }
      const normalized = streamixPathKey(fileName);
      // An SFC's semantic program holds the virtual `<name>.vue.ts` script
      // overlay, never the authored `<name>.vue` file itself.
      const virtualVueName = /\.vue$/i.test(fileName)
        ? streamixPathKey(fileName.replace(/\.vue$/i, '.vue.ts'))
        : undefined;
      let matched = false;
      for (const [key, program] of programs) {
        // A source edit changes symbol identity for every project that has
        // already resolved that file; unrelated projects keep their graph.
        const configFilePath = program.getCompilerOptions()['configFilePath'];
        if ((typeof configFilePath === 'string' && streamixPathKey(configFilePath) === normalized) ||
            program.getSourceFiles().some(file => streamixPathKey(file.fileName) === normalized ||
              (virtualVueName !== undefined && streamixPathKey(file.fileName) === virtualVueName))) {
          programs.delete(key);
          matched = true;
        }
      }
      // A newly created module can satisfy an import that previously failed
      // to resolve, and that dependency is absent from every cached graph.
      if (!matched && change.event === 'create' && /\.(?:[cm]?[jt]sx?|vue)$/i.test(fileName)) {
        programs.clear();
      }
    },
  };
}

/** A hash in a directory or file name is valid on disk, including on Windows. */
function sourceFileName(id: string): string {
  const path = id.split('?', 1)[0];
  if (!path.includes('#') || existsSync(path)) return path;
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const fragment = /\.(?:vue|[cm]?[jt]sx?|json)#/i.exec(path.slice(separator + 1));
  return fragment ? path.slice(0, separator + fragment.index + fragment[0].length) : path;
}
