import { existsSync } from "node:fs";
import type { Plugin } from "vite";
import { basename, dirname } from "node:path";
import ts from "typescript";
import {
  formatReactJsxDiagnostics,
  transformReactJsx,
} from "@epikodelabs/streamix/react/compiler";
import {
  streamixPathKey,
  composeStreamixSourceMaps,
  createStreamixProgram,
  createTokenSourceMap,
  findStreamixProgramConfig,
  injectIntrospectionActivation,
  instrumentStreamixSource,
  streamixScriptKind,
} from "@epikodelabs/streamix/compiler";

export interface StreamixReactViteOptions {
  /** Optional filter for authored TS/TSX/JS/JSX modules; node_modules is always excluded. */
  readonly include?: (id: string) => boolean;
  /**
   * Builds the app with the inspector, mirroring the Angular builder's flag:
   * factory calls register with `__streamixDebug` and the entry gets
   * first-import activation/`__streamixMount()`. Off (default) — completely without.
   */
  readonly introspection?: boolean;
}

const ENTRY_NAMES = ["main.tsx", "main.jsx", "main.ts", "main.js", "index.tsx", "index.jsx", "index.ts", "index.js"];

/**
 * Native Vite host for the Streamix React compiler. Put this plugin before
 * the React JSX plugin so Streamix sees authored TSX and Vite composes the
 * returned original-source map with its normal JSX/source-map pipeline.
 */
export function sx(options: StreamixReactViteOptions = {}): Plugin {
  const programs = new Map<string, ts.Program>();
  const programFor = (fileName: string, source: string): ts.Program => {
    // A solution-style app tsconfig (`files: []` + references) leaves the
    // checker with no roots; the shared resolver falls back to the Vite
    // workspace config so instrumentation never queries unloaded nodes.
    const config = findStreamixProgramConfig(dirname(fileName), process.cwd());
    const key = config.configPath ?? `standalone:${fileName}`;
    const cached = programs.get(key);
    // A Vite transform may receive an in-memory HMR edit not written to disk.
    // Never silently discard semantic analysis because its TS SourceFile is stale.
    if (cached?.getSourceFile(fileName)?.text === source) return cached;
    const program = createStreamixProgram(config, new Map([[fileName, source]]), cached);
    programs.set(key, program);
    return program;
  };

  return {
    name: "streamix-react",
    enforce: "pre",
    // An introspection build must activate the inspector even outside the dev
    // server, where Vite would otherwise leave import.meta.env.DEV false.
    config: () => options.introspection
      ? { define: { "import.meta.env.DEV": "true" } }
      : undefined,
    transform(source, id) {
      const fileName = sourceFileName(id);
      if (!/\.[jt]sx?$/i.test(fileName) || /\.(?:d|spec|test)\.[jt]sx?$/i.test(fileName) ||
          fileName.replace(/\\/g, "/").includes("/node_modules/")) return null;
      if (options.include && !options.include(fileName)) return null;
      // Adopt only files the compiler can touch: authored JSX, or a Streamix
      // import (reactive lowering applies to plain TS modules too). A regex
      // over comparisons (`a<b&&c>d`) and type assertions (`<Foo>x`) guessed
      // JSX and paid for a full semantic program; parse the extension-valid
      // candidates instead and skip everything else before programFor.
      const isEntry = options.introspection && ENTRY_NAMES.includes(basename(fileName).toLowerCase());
      if (!source.includes("@epikodelabs/streamix") && !containsJsx(source, fileName)) {
        if (!isEntry) return null;
        const code = injectIntrospectionActivation(source, fileName);
        return { code, map: createTokenSourceMap(source, code, fileName) };
      }

      const result = transformReactJsx(source, fileName, { program: programFor(fileName, source) });
      for (const warning of result.diagnostics.filter(item => item.category === "warning")) {
        this.warn(formatReactJsxDiagnostics(source, fileName, [warning]));
      }
      const errors = result.diagnostics.filter(diagnostic => diagnostic.category === "error");
      if (errors.length > 0) {
        this.error(formatReactJsxDiagnostics(source, fileName, errors));
      }
      let code = result.code;
      const map = result.sourceMap && {
        ...result.sourceMap,
        sources: [...result.sourceMap.sources],
        sourcesContent: [...result.sourceMap.sourcesContent],
        names: [...result.sourceMap.names],
      };
      const stageMaps: ReturnType<typeof createTokenSourceMap>[] = [];
      const applyStage = (next: string): void => {
        if (next === code) return;
        stageMaps.unshift(createTokenSourceMap(code, next, fileName));
        code = next;
      };
      if (options.introspection) {
        // Registration after adoption (compiler ordering): wrap factory calls
        // in the transformed text, where the atom type is already resolved.
        const program = programFor(fileName, code);
        const sourceFile = program.getSourceFile(fileName);
        if (sourceFile) {
          applyStage(instrumentStreamixSource({ file: sourceFile, checker: program.getTypeChecker(),
            sourcePath: fileName, enabled: true }));
        }
        if (isEntry) applyStage(injectIntrospectionActivation(code, fileName));
      }
      if (stageMaps.length === 0) return { code, map };
      const original = map ?? createTokenSourceMap(source, result.code, fileName);
      return { code, map: composeStreamixSourceMaps([...stageMaps, original]) };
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
      let matched = false;
      for (const [key, program] of programs) {
        // A source edit changes symbol identity for every project that has
        // already resolved that file; unrelated projects keep their graph.
        const configFilePath = program.getCompilerOptions()["configFilePath"];
        if ((typeof configFilePath === "string" && streamixPathKey(configFilePath) === normalized) ||
            program.getSourceFiles().some(file => streamixPathKey(file.fileName) === normalized)) {
          programs.delete(key);
          matched = true;
        }
      }
      // A newly created module can satisfy an import that previously failed
      // to resolve, and that dependency is absent from every cached graph.
      if (!matched && change.event === "create" && /\.[cm]?[jt]sx?$/i.test(fileName)) programs.clear();
    },
  };
}

/** A hash in a directory or file name is valid on disk, including on Windows. */
function sourceFileName(id: string): string {
  const path = id.split("?", 1)[0];
  if (!path.includes("#") || existsSync(path)) return path;
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const fragment = /\.(?:[cm]?[jt]sx?|json)#/i.exec(path.slice(separator + 1));
  return fragment ? path.slice(0, separator + fragment.index + fragment[0].length) : path;
}


/** True only when the source parses to a real JSX node in a JSX-capable file. */
function containsJsx(source: string, fileName: string): boolean {
  if (!/\.[jt]sx$/i.test(fileName)) return false;
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    streamixScriptKind(fileName),
  );
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

