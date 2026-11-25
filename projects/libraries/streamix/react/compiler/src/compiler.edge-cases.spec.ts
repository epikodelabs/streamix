import { transformReactJsx } from "./compiler";

describe("React JSX compiler edge cases", () => {
  it("does not inject runtime code when a component has no reactive JSX read", () => {
    const result = transformReactJsx(`
      function Label({ text }: { text: string }) {
        return <span>{text}</span>;
      }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).not.toContain("useStreamixSource");
    expect(result.code).toContain("<span>{text}</span>");
    expect(result.sourceMap?.sources.length).toBe(1);
    expect(result.sourceMap?.sourcesContent.join("\n")).toContain("function Label");
    expect(result.sourceMap?.mappings.length).toBeGreaterThan(0);
    expect((result.sourceMap?.mappings.match(/,/g) ?? []).length).toBeGreaterThan(1);
  });

  it("subscribes to a module-owned atom without changing its ownership", () => {
    const result = transformReactJsx(`
      const status = atom("Saved");
      function Status() { return <output>{status}</output>; }
    `);

    expect(result.bindingCount).toBe(1);
    expect(result.code).toContain("const status = atom(\"Saved\")");
    expect(result.code).toContain('useStreamixSource(status, "status")');
    expect(result.code).not.toContain("status.dispose");
  });

  it("lowers a component-local atom into a stable React-owned slot", () => {
    const result = transformReactJsx(`
      function Counter() {
        let count = atom(0);
        return <button>{count}</button>;
      }
    `);

    expect(result.code).toContain('import { useStreamixAfterCommit, useStreamixLocal, __streamixTrace, useStreamixSource } from "@epikodelabs/streamix/react"');
    expect(result.code).toContain("let count = useStreamixLocal(() => atom(0))");
    expect(result.code).toContain('useStreamixSource(count, "count")');
  });

  it("rejects component-local reactive declarations nested in blocks", () => {
    const result = transformReactJsx(`
      import { atom } from '@epikodelabs/streamix';
      function Counter() { if (true) { const count = atom(0); return <output>{count}</output>; } return null; }
    `);
    expect(result.diagnostics.some(item => item.message.includes('nested block'))).toBeTrue();
  });

  it("subscribes once when the same atom appears in several JSX expressions", () => {
    const result = transformReactJsx(`
      const status = atom("Saved");
      function Status() {
        return <section title={status}><p>{status}</p><p>{status + "!"}</p></section>;
      }
    `);

    expect(result.bindingCount).toBe(1);
    expect((result.code.match(/useStreamixSource\(status, "status"\)/g) ?? []).length).toBe(1);
  });

  it("subscribes independently to each directly-read scope field", () => {
    const result = transformReactJsx(`
      const state = scope({ title: "Ready", enabled: true });
      function Panel() {
        return <input value={state.title} checked={state.enabled} />;
      }
    `);

    expect(result.bindingCount).toBe(2);
    expect(result.code).toContain('useStreamixSource(state.get("title"), "state.title")');
    expect(result.code).toContain('useStreamixSource(state.get("enabled"), "state.enabled")');
  });

  it("uses the current atom value for the right hand side of a direct assignment", () => {
    const result = transformReactJsx(`
      let count = atom(0);
      function Counter() {
        return <button onClick={() => count = count + 1}>{count}</button>;
      }
    `);

    expect(result.code).toContain("count.next(__streamixAssigned");
    expect(result.code).toContain("})(count.value + 1)");
    expect(result.code).not.toContain("count.next(__streamixBinding");
  });

  it("supports static aliases, dynamic selections from known atom maps, and compound writes", () => {
    const result = transformReactJsx(`
      let count = atom(0);
      const alternate = atom(10);
      function Counter({ useAlternate }: { useAlternate: boolean }) {
        let alias = count;
        const choices = { count, alternate };
        return <button onClick={() => alias += 1}>{useAlternate ? alternate : alias}:{choices[useAlternate ? "alternate" : "count"]}</button>;
      }
    `);

    expect(result.code).toContain("alias.next(__streamixAssigned");
    expect(result.code).toContain("})(alias.value + 1)");
    // Dynamic selections are type-agnostic at the subscription boundary so a
    // heterogeneous atom union still satisfies the generated call.
    expect(result.code).toContain('useStreamixSource(useAlternate ? alternate : alias as any, "useAlternate ? alternate : alias")');
    expect(result.code).toContain('useStreamixSource(choices[useAlternate ? "alternate" : "count"] as any, "choices[useAlternate ? \\"alternate\\" : \\"count\\"]")');
  });

  it("lowers direct writes to writable const atoms and their const aliases", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() {
        const alias = count;
        return <button onClick={() => { count = 1; alias += 2; }}>{count}</button>;
      }
    `);

    expect(result.diagnostics).toEqual([]);
    expect(result.code).toContain("count.next(1)");
    expect(result.code).toContain("alias.next(alias.value + 2)");
  });

  it("leaves scope property writes as normal scope JavaScript semantics", () => {
    const result = transformReactJsx(`
      const state = scope({ title: "Ready" });
      function Panel() {
        return <input value={state.title} onChange={event => state.title = event.target.value} />;
      }
    `);

    expect(result.code).toContain("state.title = event.target.value");
    expect(result.code).not.toContain("state.title.next");
  });

  it("does not rewrite a locally shadowed atom name in a nested callback", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() {
        return <button onClick={() => {
          const count = 7;
          return count;
        }}>{count}</button>;
      }
    `);

    // The JSX child reads the atom, while the callback keeps its lexical local.
    expect(result.bindingCount).toBe(1);
    expect(result.code).toContain("const count = 7");
    expect(result.code).not.toContain("count.next(7)");
  });

  it("does not treat destructured aliases as reactive bindings", () => {
    const result = transformReactJsx(`
      const model = { count: atom(0) };
      const { count: total } = model;
      function Counter() { return <span>{total}</span>; }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).not.toContain("useStreamixSource");
  });

  it("tracks module-level aliases and destructuring from a proven atom map", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      const model = { count };
      const { count: total } = model;
      function Counter() { return <span>{total}:{model.count}</span>; }
    `);

    expect(result.bindingCount).toBe(2);
    expect(result.code).toContain('useStreamixSource(total, "total")');
    expect(result.code).toContain('useStreamixSource(count, "count")');
  });

  it("tracks destructured aliases and static object paths from a known atom map", () => {
    const result = transformReactJsx(`
      let count = atom(0);
      function Counter() {
        const model = { count };
        let { count: total } = model;
        return <button onClick={() => model.count++}>{total}:{model.count}</button>;
      }
    `);

    expect(result.bindingCount).toBe(2);
    expect(result.code).toContain('useStreamixSource(total, "total")');
    expect(result.code).toContain("count.next(");
    expect(result.code).toContain("__streamixPrevious");
  });

  it("does not rewrite computed property access as a scope-field subscription", () => {
    const result = transformReactJsx(`
      const state = scope({ title: "Ready" });
      const field = "title";
      function Panel() { return <span>{state[field]}</span>; }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).toContain("state[field]");
    expect(result.diagnostics[0].message).toContain("Dynamic scope-field reads");
  });

  it("preserves an atom reference when it is passed to a component prop", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Child({ source }: { source: unknown }) { return <span>{String(source)}</span>; }
      function Parent() { return <Child source={count} />; }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).toContain("<Child source={count}/>");
  });

  it("reads a destructured atom prop typed with typeof directly in JSX", () => {
    const result = transformReactJsx(`
      const title = atom("Ready");
      function Editor({ source }: { source: typeof title }) {
        return <input value={source} />;
      }
      function Screen() { return <Editor source={title} />; }
    `);

    expect(result.bindingCount).toBe(1);
    expect(result.code).toContain('useStreamixSource(source, "source")');
    expect(result.code).toContain("<Editor source={title}/>");
  });

  it("reads a destructured scope prop typed with typeof at field granularity", () => {
    const result = transformReactJsx(`
      const state = scope({ title: "Ready", enabled: true });
      function Editor({ model }: { model: typeof state }) {
        return <input checked={model.enabled} value={model.title} />;
      }
      function Screen() { return <Editor model={state} />; }
    `);

    expect(result.bindingCount).toBe(2);
    expect(result.code).toContain('useStreamixSource(model.get("enabled"), "model.enabled")');
    expect(result.code).toContain('useStreamixSource(model.get("title"), "model.title")');
    expect(result.code).toContain("<Editor model={state}/>");
  });

  it("still passes an atom snapshot to a native DOM property", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Field() { return <input value={count} />; }
    `);

    expect(result.bindingCount).toBe(1);
    expect(result.code).toContain("<input value={__streamixBinding0}/>");
  });

  it("preserves an explicit atomRef at a component boundary", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Parent() { return <Child source={atomRef(count)} />; }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).toContain("<Child source={atomRef(count)}/>");
  });

  it("preserves an explicit atomRef across a custom-element boundary", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Parent() { return <x-counter source={atomRef(count)} />; }
    `);

    expect(result.bindingCount).toBe(0);
    expect(result.code).toContain("<x-counter source={atomRef(count)}/>");
  });

  it("does not lower atoms passed to source-expecting methods", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      const derivedPipe = derived(() => pipe(count, share()));
      function App() {
        return <>
          <Child source={atomRef(count)} />
          <output>{pipe(count, share())}</output>
          <small>{atomRef(count)}</small>
          <button onClick={() => { pipe(count, share()); send(atomRef(count)); send(count); }}>
            run
          </button>
        </>;
      }
    `);

    expect(result.code).toContain("pipe(count, share())");
    expect(result.code).toContain("send(atomRef(count))");
    expect(result.code).toContain("<small>{atomRef(count)}</small>");
    // A value parameter is still lowered.
    expect(result.code).toContain("send(count.value)");
  });

  it("preserves prefix and postfix update expression results", () => {
    const result = transformReactJsx(`
      let count = atom(0);
      function Counter() { return <button onClick={() => count++}>{count}</button>; }
    `);

    expect(result.code).toContain("__streamixPrevious");
    expect(result.code).toContain("count.next(");
  });

  it("lowers fully-known destructured assignments without re-evaluating the right side", () => {
    const result = transformReactJsx(`
      let count = atom(0);
      let total = atom(0);
      function Counter() {
        return <button onClick={() => ({ count, total } = load())}>{count}:{total}</button>;
      }
    `);

    expect(result.diagnostics.length).toBe(0);
    expect(result.code).toContain("const __streamixAssigned");
    expect(result.code).toContain("count.next(__streamixAssigned");
    expect(result.code).toContain("total.next(__streamixAssigned");
  });

  it("uses the shared concurrent-safe runtime rather than injecting subscriptions into JSX", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() { return <span>{count}</span>; }
    `);

    expect(result.code).toContain('from "@epikodelabs/streamix/react"');
    expect(result.code).toContain('useStreamixSource(count, "count")');
    expect(result.code).not.toContain("source.subscribe");
  });

  it("delegates Strict Mode-safe teardown to the shared runtime", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() { return <span>{count}</span>; }
    `);

    expect(result.code).toContain("useStreamixSource");
    expect(result.code).not.toContain("queueMicrotask");
  });

  it("uses one shared registry implementation for unmount cleanup", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() { return <span>{count}</span>; }
    `);

    expect(result.code).toContain('from "@epikodelabs/streamix/react"');
    expect(result.code).not.toContain("__streamixSubscriptions");
  });

  it("delegates server snapshot reads to the shared runtime", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() { return <span>{count}</span>; }
    `);

    expect(result.code).toContain('useStreamixSource(count, "count")');
    expect(result.code).not.toContain("return source.value");
  });

  it("traces committed component renders without a render-phase side effect", () => {
    const result = transformReactJsx(`
      const count = atom(0);
      function Counter() { return <span>{count}</span>; }
    `);

    expect(result.code).toContain('__streamixTrace("render", "Counter")');
    expect(result.code).toContain("useStreamixAfterCommit(() => {");
  });

  it("adopts cast-wrapped and parenthesized reactive initializers", () => {
    const result = transformReactJsx(`
      import { atom, type Writable } from '@epikodelabs/streamix';
      export const count = atom(1) as Writable<number>;
      export const total = atom(2) satisfies Writable<number>;
      const rate = (atom(3));
      function Counter() {
        let local = (atom(0)) as Writable<number>;
        return <button onClick={() => { local++; }}>{count}{total}{rate}{local}</button>;
      }
    `);

    expect(result.diagnostics).toEqual([]);
    // Authored declarations stay raw; the subscriptions bridge them.
    expect(result.code).toContain('const count = atom(1) as Writable<number>;');
    expect(result.code).toContain('useStreamixSource(count, "count")');
    expect(result.code).toContain('useStreamixSource(total, "total")');
    expect(result.code).toContain('useStreamixSource(rate, "rate")');
    // Component-local `let` casts stay writable: the increment lowers.
    expect(result.code).toContain('local.next(');
    expect(result.code).toContain('useStreamixLocal(() => (atom(0)) as Writable<number>)');
  });

  it("reports cast-wrapped reactive declarations in nested blocks", () => {
    const result = transformReactJsx(`
      import { atom, type Writable } from '@epikodelabs/streamix';
      export function Counter() {
        if (true) { const count = atom(0) as Writable<number>; return <span>{count}</span>; }
        return null;
      }
    `);
    expect(result.diagnostics.some(item => item.message.includes('nested block'))).toBeTrue();
  });
});
