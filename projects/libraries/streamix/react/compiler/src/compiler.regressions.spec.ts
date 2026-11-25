import { transformReactJsx } from "./compiler";
import ts from "typescript";

describe("Streamix React adoption regressions", () => {
  it("adopts arrow components and preserves local atom ownership without JSX reads", () => {
    const arrow = transformReactJsx(`const status = atom("Ready"); export const App = () => <div>{status}</div>;`);
    expect(arrow.bindingCount).toBe(1);
    expect(arrow.code).toContain('useStreamixSource(status, "status")');
    const owner = transformReactJsx(`function Parent() { let count = atom(0); return <Child source={count}/>; }`);
    expect(owner.code).toContain("useStreamixLocal(() => atom(0))");
  });

  it("lowers reads under pure unary operators but keeps increment writes intact", () => {
    // A boolean toggle reads the atom under `!`; lowering the write but not
    // the read emits `.next(!atomObject)` — always false, the toggle breaks.
    const toggle = transformReactJsx(`
      let on = atom(true);
      function View() {
        return <button onClick={() => on = !on}>{on ? "on" : "off"}</button>;
      }
    `);
    expect(toggle.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(toggle.code).toContain("on.next(__streamixAssigned");
    expect(toggle.code).toContain("})(!on.value)");
    const counter = transformReactJsx(`
      let count = atom(0);
      function View() { return <button onClick={() => count++}>{count}</button>; }
    `);
    expect(counter.code).toMatch(/count\.next\(/);
    expect(counter.code).not.toContain("count.value++");
  });

  it("does not duplicate authored runtime hook imports", () => {
    // An author may import hooks explicitly (e.g. for a snapshot effect);
    // the injected runtime import must skip already-bound names or the
    // virtual project fails with TS2300 duplicate identifier.
    const result = transformReactJsx(`
      import { useStreamixLocal, useStreamixAfterCommit } from "@epikodelabs/streamix/react";
      let clicks = atom(0);
      function View() {
        const slot = useStreamixLocal(() => ({ seen: 0 }));
        useStreamixAfterCommit(() => { slot.seen = clicks.value; });
        return <button onClick={() => clicks++}>{clicks}</button>;
      }
    `);
    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    const imports = result.code.match(/import \{[^}]*\} from "@epikodelabs\/streamix\/react";/g) ?? [];
    const bound = imports.flatMap(line => line.match(/\{([^}]*)\}/)![1].split(",").map(name => name.trim()));
    expect(new Set(bound).size).toBe(bound.length);
    expect(result.code).toContain("useStreamixLocal(() => ({ seen: 0 }))");
  });

  it("does not corrupt property names, shadowing parameters, or const comparisons", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function View({obj, items}) {
        return <main>{obj.count}{items.map(count => <span>{count}</span>)}
          <button onClick={() => { if (count === 0) done(); }}>{count}</button>
        </main>;
      }
    `);
    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toContain("obj.count");
    expect(result.code).toContain("items.map(count => <span>{count}</span>)");
    expect(result.code).not.toContain("obj.__streamixBinding");
  });

  it("does not adopt foreign imports as Streamix factories", () => {
    const result = transformReactJsx(`import { flow } from "lodash"; const pipeline = flow(f, g); function View() { return <b>{pipeline(1)}</b>; }`);
    expect(result.bindingCount).toBe(0);
  });

  it("recognizes imported factory aliases", () => {
    const result = transformReactJsx(`import { atom as writable } from "@epikodelabs/streamix"; const value = writable(1); function View() { return <b>{value}</b>; }`);
    expect(result.bindingCount).toBe(1);
  });

  it("preserves the use client directive at the start of the module", () => {
    const result = transformReactJsx(`"use client"; const status = atom(1); function View() { return <b>{status}</b>; }`);
    expect(result.code.trimStart().startsWith('"use client";')).toBe(true);
  });

  it("keeps an authored ts-nocheck pragma effective above the generated import", () => {
    const result = transformReactJsx(`// @ts-nocheck -- compiled by @epikodelabs/streamix/react/builder before TypeScript checks JSX.\nconst status = atom(1); function View() { return <b>{status}</b>; }`);
    expect(result.code.startsWith("// @ts-nocheck")).toBe(true);
    // The generated import's binding list may grow; only its placement above
    // the pragma matters for TypeScript to honor it.
    expect(/^\/\/ @ts-nocheck[^\n]*\nimport \{[^}]*useStreamixSource/.test(result.code)).toBe(true);
  });

  it("rejects local reactive declarations after a possible early return", () => {
    const result = transformReactJsx(`
      function App({ enabled }: { enabled: boolean }) {
        if (!enabled) return null;
        const count = atom(0);
        return <output>{count}</output>;
      }
    `);
    expect(result.diagnostics.some(diagnostic => diagnostic.category === "error" && diagnostic.message.includes("after a possible return"))).toBe(true);
    expect(result.code).not.toContain("useStreamixLocal");
  });

  it("uses a host TypeScript program to refuse same-named non-Streamix factories", () => {
    const fileName = "/workspace/Counter.tsx";
    const source = `
      const atom = (value: number) => ({ value });
      const count = atom(0);
      export function Counter() { return <span>{count}</span>; }
    `;
    const host: ts.CompilerHost = {
      getSourceFile: name => name === fileName
        ? ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
        : undefined,
      getDefaultLibFileName: () => "",
      writeFile: () => undefined,
      getCurrentDirectory: () => "/workspace",
      getCanonicalFileName: name => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: name => name === fileName,
      readFile: name => name === fileName ? source : undefined,
      getDirectories: () => [],
    };
    const program = ts.createProgram([fileName], { jsx: ts.JsxEmit.Preserve, noLib: true }, host);

    const result = transformReactJsx(source, fileName, { program });
    expect(result.bindingCount).toBe(0);
    expect(result.code).not.toContain("useStreamixSource");
  });

  it("keeps atoms for parameters typed as Streamix sources", () => {
    const fileName = "/virtual/App.tsx";
    const store = "/virtual/@epikodelabs/streamix/index.ts";
    const source = `import { atom, type Readable } from "@epikodelabs/streamix";
function sendSource(source: Readable<number>) { return source; }
function sendValue(value: number) { return value; }
export function App() {
  const count = atom(0);
  return <button onClick={() => { sendSource(count); sendValue(count); }}>run</button>;
}`;
    const storeSource = `export interface Readable<T> {
  readonly type: "atom";
  readonly value: T;
  subscribe(callback?: (...args: any[]) => any): any;
}
export declare function atom<T>(value: T): Readable<T> & { next(value: T): void };`;
    const files = new Map([[fileName, source], [store, storeSource]]);
    const options: ts.CompilerOptions = {
      jsx: ts.JsxEmit.Preserve,
      noLib: true,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
    };
    const host: ts.CompilerHost = {
      getSourceFile: (name, languageVersion) => files.has(name)
        ? ts.createSourceFile(name, files.get(name)!, languageVersion, true, name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
        : undefined,
      getDefaultLibFileName: () => "",
      writeFile: () => undefined,
      getCurrentDirectory: () => "/virtual",
      getCanonicalFileName: name => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: name => files.has(name),
      readFile: name => files.get(name),
      resolveModuleNames: names => names.map(name => name === "@epikodelabs/streamix"
        ? { resolvedFileName: store, extension: ts.Extension.Ts } : undefined),
      getDirectories: () => [],
    };
    const program = ts.createProgram([fileName, store], options, host);

    const result = transformReactJsx(source, fileName, { program });

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toContain("sendSource(count)");
    expect(result.code).toContain("sendValue(count.value)");
  });

  it("lowers every supported compound write instead of assigning to the atom object", () => {
    const result = transformReactJsx(`
      let count = atom(2);
      let flag = atom(true);
      let guess = atom(0);
      export function Counter() {
        count **= 3;
        count <<= 1;
        count >>= 1;
        count >>>= 1;
        count *= 4;
        count &&= flag;
        count ||= guess;
        count ??= guess;
        return <output>{count}</output>;
      }
    `);

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toContain("count.next(count.value ** 3)");
    expect(result.code).toContain("count.next(count.value << 1)");
    expect(result.code).toContain("count.next(count.value >> 1)");
    expect(result.code).toContain("count.next(count.value >>> 1)");
    expect(result.code).toContain("count.next(count.value * 4)");
    expect(result.code).toContain("count.next(flag.value)");
    // Short-circuit writes only assign when the operator's condition holds,
    // and the conditional form keeps the right side in the enclosing scope so
    // `await`/`yield` operands stay valid.
    expect(result.code).toContain("count.value && count.next(flag.value)");
    expect(result.code).toContain("count.value || count.next(guess.value)");
    expect(result.code).toContain("count.value ?? count.next(guess.value)");
    expect(result.code).not.toContain("__streamixCurrent");
  });

  it("lowers explicit .value reads in JSX without producing a second .value", () => {
    const result = transformReactJsx(`
      let count = atom(2);
      const model = { count };
      export function Counter({ k }: { k: string }) {
        count = count.value + 1;
        return <output title={count.value.toFixed(2)}>{model[k].value}{model.count.value}</output>;
      }
    `);

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toContain("count.next(count.value + 1)");
    expect(result.code).toContain('useStreamixSource(model[k] as any, "model[k]")');
    expect(result.code).toContain('useStreamixSource(count, "count")');
    expect(result.code).not.toContain(".value.value");
    expect(result.code).toContain(".toFixed(2)");
  });

  it("keeps generated hooks before a possible return even with unrelated locals", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      export function Counter({ open }: { open: boolean }) {
        const label = "counter";
        if (!open) return null;
        const detail = "static";
        return <output data-label={label}>{count}</output>;
      }
    `);

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    const hookIndex = result.code.indexOf("useStreamixSource(count");
    const returnIndex = result.code.indexOf("if (!open)");
    expect(hookIndex).toBeGreaterThan(-1);
    expect(returnIndex).toBeGreaterThan(-1);
    expect(hookIndex).toBeLessThan(returnIndex);
  });

  it("reports a reactive binding that can only be initialized after a possible return", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      export function Counter({ open }: { open: boolean }) {
        if (!open) return null;
        const alias = count;
        return <output>{alias}</output>;
      }
    `);

    expect(result.diagnostics.some(d => d.category === "error" && d.message.includes("would run conditionally"))).toBe(true);
  });

  it("keeps heterogeneous dynamic selections type-agnostic at the generated call", () => {
    const result = transformReactJsx(`
      const title = atom("Ready");
      const count = atom(0);
      const model = { title, count };
      export function View({ key }: { key: string }) {
        return <output>{model[key]}</output>;
      }
    `);

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toContain("useStreamixSource(model[key] as any, \"model[key]\")");
  });

  it("traces committed renders for arrow and memo components under their declared name", () => {
    const arrow = transformReactJsx(`const status = atom("Ready"); export const App = () => <div>{status}</div>;`);
    expect(arrow.code).toContain('__streamixTrace("render", "App")');
    // The commit trace carries the component's own sources for attribution.
    expect(arrow.code).toMatch(/useStreamixAfterCommit\([\s\S]*?\[status\]/);

    const memo = transformReactJsx(`
      import { memo } from "react";
      const status = atom("Ready");
      export const App = memo(() => <div>{status}</div>);
    `);
    expect(memo.code).toContain('__streamixTrace("render", "App")');
    expect(memo.code).toMatch(/useStreamixAfterCommit\([\s\S]*?\[status\]/);
  });

  it("passes scope members and dynamic selections to the commit trace", () => {
    const result = transformReactJsx(`
      import { atom, scope } from "@epikodelabs/streamix";
      const count = atom(0);
      const model = { count };
      export function View({ key }: { key: string }) {
        const state = scope({ label: "Ready" });
        return <output>{state.label}{model[key]}</output>;
      }
    `);

    expect(result.diagnostics.filter(d => d.category === "error")).toEqual([]);
    expect(result.code).toMatch(/useStreamixAfterCommit\([\s\S]*?\[state\.get\("label"\), model\[key\]\]/);
  });

  it("lowers standalone derived callbacks to tracked value reads", () => {
    const result = transformReactJsx(`
      import { atom, derived } from "@epikodelabs/streamix";
      const count = atom(0);
      const summary = derived(() => count);
    `);

    expect(result.code).toContain('derived(() => count.value)');
  });
});
