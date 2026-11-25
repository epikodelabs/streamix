# React Adoption Layer

`@epikodelabs/streamix/react` is a compiler-first integration for React.
Write Streamix atoms and scopes directly in TSX or JSX; the compiler lowers JSX reads
to React's concurrent-safe external-store contract.

Before an atom or flow emits, adapter reads expose `undefined`. Pending values
render empty and are falsy in conditionals, on both the server and the client;
the internal `NO_INITIAL_VALUE` sentinel stays in the core. Supply an initial
value or use a fallback such as `value ?? 'Loading'` when needed.

```tsx
import { atom, scope } from "@epikodelabs/streamix";

export function Profile() {
  let name = atom("Ada");
  const state = scope({ saved: true });

  return (
    <section>
      <input value={name} onChange={event => name = event.target.value} />
      <p>{state.saved ? "Saved" : "Editing"}: {name}</p>
    </section>
  );
}
```

No subscription hook belongs in ordinary application component code.

Class components receive subscribed values through a generated wrapper.
Use `count.next(value)` for atom writes in class handlers; implicit assignments
and increments are diagnosed. Function components retain assignment lowering.

## What the compiler supports

- JSX reads of `atom(...)`, `derived(...)`, `flow(...)`, and scope fields.
- Stable component-local atom, derived, flow, and scope ownership.
- Direct, compound, prefix/postfix, and fully-known destructured atom writes.
- Static aliases, destructuring, literal atom maps, and conditional selection.
- Atom-reference transport to capitalized React components.
- Concurrent-safe reads through `useSyncExternalStore`; subscriptions begin only
  after a render commits.
- Anonymous `export default` function and class components, plus React `memo` /
  `forwardRef` wrappers (including named import aliases and React namespace imports).

```tsx
let primary = atom("Primary");
const secondary = atom("Secondary");
const choices = { primary, secondary };

function Choice({ alternate }: { alternate: boolean }) {
  const { primary: selected } = choices;
  return <button onClick={() => primary++}>
    {choices[alternate ? "secondary" : "primary"]}: {selected}
  </button>;
}
```

Scope fields are granular:

```tsx
const state = scope({ title: "Ready", enabled: true });

return <input
  checked={state.enabled}
  onChange={event => state.enabled = event.target.checked}
  value={state.title}
/>;
```

**Class components and wrappers:** implicit reactive JSX reads are supported in
named classes and anonymous `export default class` declarations through an
internal function-component subscription boundary. Anonymous default classes
receive private generated names; their default export remains the wrapper.
Callbacks passed to a higher-order wrapper are compiled when they are assigned
to a capitalized component binding, including application-defined wrappers.
Generated function bindings retain the `useStreamixSource()` snapshot for the
whole mounted lifetime. On unmount, the external-store cleanup releases the
subscription once its final consumer leaves; class adapters pass those retained
snapshots to their private inner class rather than rereading mutable sources.
Component-local reactive declarations must be direct component-body statements:
conditional and loop-local declarations are rejected so generated React hooks
never become conditional.

## Prop boundaries

Atoms are values in JSX and native DOM props, but references when passed to a
capitalized React component:

```tsx
const title = atom("Ready");

function Editor({ source }: { source: typeof title }) {
  return <input value={source} />;
}

<Editor source={title} />;
```

For custom elements or third-party components, mark a reference explicitly:

```tsx
import { atomRef } from "@epikodelabs/streamix/react";

<x-editor source={atomRef(title)} />;
```

`atomRef` is the default explicit atom transport. A bare atom remains an
implicit reference only at capitalized React component boundaries; everywhere
else, use `atomRef` to pass the source rather than its value.

Compiled handlers and formulas keep an atom when the parameter is typed as a
Streamix source or the call is a known source API (`pipe`, `read`,
`useWritable`, ...). Value parameters still receive the current value.

Scopes can cross a component boundary the same way. Type the destructured prop
as `typeof state`, then read its fields directly:

```tsx
function Summary({ model }: { model: typeof state }) {
  return <output>{model.title}</output>;
}

<Summary model={state} />;
```

## Strict Mode, Activity, and ownership

Local reactive declarations are stable for a committed component instance.
For an ordinary mounted component with no explicit lifetime, they dispose on
effect cleanup (after a Strict Mode-safe microtask grace period). **React
Activity / Offscreen can run that cleanup merely because a tree is hidden.**
React has no effect-cleanup signal that distinguishes hide from permanent
unmount, so that automatic strategy is not Activity-safe.

For Activity or any tree that may preserve hook state while hidden, explicitly
own the reactive instances *outside* the hidden subtree:

```tsx
import { createStreamixLifetime, StreamixLifetimeProvider } from "@epikodelabs/streamix/react";

const lifetime = createStreamixLifetime(); // owned by your feature / route host
root.render(
  <StreamixLifetimeProvider lifetime={lifetime}>
    <Activity mode="visible"><Screen /></Activity>
  </StreamixLifetimeProvider>
);
// When the feature is permanently removed, not when Activity is hidden:
root.unmount();
lifetime.dispose();
```

This lifetime also owns `useResource` resources and cancels them when disposed.
Resource replacements resulting from dependency changes still cancel the old
resource. The tradeoff is deliberate: child instances remain retained after a
child unmount until their parent lifetime is disposed. Choose an appropriately
short-lived feature/route boundary, never a global lifetime for transient lists.

React development Strict Mode may abandon an initial render, so factory
initialization must be render-pure. The compiler rejects obvious render work
in a local initializer: unknown calls, `new`, `await`, and writes. Only
*committed* instances are registered in an explicit lifetime.

Start work from an effect, event handler, route loader, or explicit resource
preload. A hook cannot retroactively give an abandoned render a committed
identity.

## Builder setup

### Native Vite React

Install the compiler peer explicitly in consuming projects:

```bash
npm install --save-dev typescript@^5.5
```

The published Streamix root manifest already lists `typescript` as an
**optional peer**, because the vanilla runtime does not need the compiler.
Using `@epikodelabs/streamix/react/compiler`, `/vite`, or `/builder` makes it a
required *consumer dependency*. JavaScript-only Vite projects also need it.

Use the Vite plugin before the React JSX plugin. It transforms authored
`.ts`, `.tsx`, `.js`, and `.jsx` modules, reports source-located compiler
diagnostics, and returns a source map Vite can compose with its usual pipeline.
Preserved tokens map to their exact authored occurrence; synthetic hook
bindings are intentionally unmapped. The generated code is a rewritten AST,
not a formatting-preserving text edit.

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { sx } from "@epikodelabs/streamix/react/vite";

export default defineConfig({
  plugins: [sx(), react()],
});
```

### Angular-hosted React

Use the Streamix React builder for `build` and `serve`, delegating to a normal
Angular application target:

```json
{
  "build": {
    "builder": "@epikodelabs/streamix/react/builder:application",
    "options": {
      "delegateTarget": "my-app:application",
      "sourceRoot": "projects/apps/my-app/src"
    }
  }
}
```

Point the delegated target at preprocessing output:

```json
{
  "browser": ".angular/.streamix/my-app/src/main.tsx",
  "tsConfig": ".angular/.streamix/my-app/tsconfig.app.json"
}
```

The builder transforms TS/TSX/JS/JSX into `.angular/.streamix/<app>/src`,
writes source maps beside transformed files, then delegates to the normal
application build. Test files and declarations remain unchanged.
`app7` is the working example.

## Editor type checking

Add the TypeScript-server plugin to a React project's `tsconfig.json`. VS Code
uses this through its built-in TypeScript extension; it is not a separate VS
Code UI extension.

```json
{
  "compilerOptions": {
    "plugins": [
      { "name": "@epikodelabs/streamix/react/editor/tsserver" }
    ]
  }
}
```

Restart the TypeScript server after installing or changing this setting. For
supported JSX expressions, the editor sees an atom as its current value (for
example `atom(1)` is a `number` in `{count.toFixed()}`), while assignments are
checked as `.next(...)` writes. Diagnostics and navigation spans map back to
the authored source. The editor also supports Streamix-authored `.ts` and
`.js` helpers. The production compiler remains authoritative for emitted
JavaScript; editor adoption of arbitrary imported symbols remains more
limited than compiler adoption through a TypeScript Program.

## Explicit runtime boundaries

Dynamic paths, re-exports, proxy/getter-backed objects, unknown third-party
props, and callbacks needing the current value remain explicit. A local
function that shadows a Streamix factory import is **not** reactive:

```tsx
import { read, write } from "@epikodelabs/streamix/react";

setTimeout(() => console.log(read(status)), 1000);
write(status, "Saved");
```

`createResource(loader)` supplies explicit abortable Suspense resources:
preload outside render, then call `read()` inside a Suspense boundary. For SSR,
use `renderAtomSnapshotScript()` on the server and
`hydrateAtomSnapshotFromDocument()` before `hydrateRoot()`.

## Tooling

`StreamixDevtools` is an opt-in panel for reactive reads, subscriptions,
writes, unsubscriptions, and committed renders. Source maps preserve positions of unchanged tokens across repeated JSX
expressions; synthesized hook machinery does not pretend to originate in
application source.

`useResource(loader, dependencies)` deliberately tracks the supplied dependency
array, not the identity of `loader`; include every prop/state input affecting
that loader. For initial Suspense, preload outside render and use
`usePreloadedResource` instead.

DevTools are enabled only when the bundler marks the build as development
(`import.meta.env.DEV`). Production bundles and bundler-less browser ESM stay
disabled; no `process` global is referenced.

## Release verification still required

The repository contains regression specs for React Activity, Strict Mode,
compiler output, Vite, and the Angular-hosted builder. Verify these against
the project's actual React, TypeScript, Vite, and builder dependencies before
release. The isolated TypeScript/compiler harness does not replace real React
Compiler, Fast Refresh, Suspense, hydration, or esbuild map-composition tests.
