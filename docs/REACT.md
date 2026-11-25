# Getting started with Streamix and React

Streamix lets React components use atoms and scopes as ordinary JSX values. The
React compiler generates concurrent-safe subscriptions; your components do not
need `useEffect` subscriptions or copied React state.

## 1. Install

Install the Streamix package together with the normal React and Vite tooling:

```sh
npm install @epikodelabs/streamix react react-dom
npm install -D typescript vite @vitejs/plugin-react
```

The compiler, Vite plugin, editor plugin, and Angular-hosted builder are
subpaths of `@epikodelabs/streamix`; importing one makes TypeScript a required
application dependency. Streamix requires React 18 or newer and TypeScript
5.9.3 or newer — including JSX-only projects.

## 2. Configure Vite

Put Streamix before the React plugin so it sees authored TSX first.

```ts
// vite.config.ts
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { sx } from '@epikodelabs/streamix/react/vite';

export default defineConfig({ plugins: [sx(), react()] });
```

The plugin transforms `.ts`, `.tsx`, `.js`, and `.jsx` modules and returns a
source map that Vite composes with the React transform.

## 3. Create your first atom

Declare a local atom directly in a component body. JSX reads its current value;
the compiler owns the subscription and removes it when the component unmounts.

```tsx
import { atom } from '@epikodelabs/streamix';

export function Counter() {
  const count = atom(0);
  return <button onClick={() => count++}>{count}</button>;
}
```

The source is stable for the committed component lifetime. Factories must be
restartable and avoid starting external work: React may discard a render.
Uncommitted instances are provisional and released after that render yields;
a later commit recreates a released instance before paint. Keep local reactive
declarations before conditional returns and outside loops or nested callbacks:
React hook order must remain static, so unsupported nested declarations fail at
build time instead of becoming a raw atom in JSX. This includes block-local
aliases of known sources and destructured atom-map members. Declare those
aliases directly in the component body as well.

Keep the atom declaration at component scope when its output is conditional.
If the atom should exist only while the branch is visible, give that branch its
own component.

```tsx
function Counter({ visible }: { visible: boolean }) {
  const count = atom(0);
  return visible ? <button>{count}</button> : null;
}
```

## 4. Group fields with a scope

Use a scope when several fields belong together. Scope fields are values in
JSX, and direct field assignments are Streamix writes.

```tsx
import { scope } from '@epikodelabs/streamix';

export function Profile() {
  const profile = scope({ name: 'Ada', subscribed: true });
  return <>
    <input value={profile.name}
      onChange={event => profile.name = event.target.value} />
    <input type="checkbox" checked={profile.subscribed}
      onChange={event => profile.subscribed = event.target.checked} />
  </>;
}
```

Nested scope objects are traversed to their atom leaves, so
`{profile.address.city}` subscribes to `profile.get('address').get('city')`.
`method(...)` members are callable actions, not sources:
`onClick={() => profile.toggle()}` stays an ordinary method call.

## 5. Derive values

Use `derived` for values computed from Streamix sources. The compiler turns
atom references in the callback into tracked value reads.

```tsx
const label = derived(() => `${count} clicks`);
return <output>{label}</output>;
```

The callback is compiled to read `count.value`, which tracks the dependency.

## 6. Pass a source to a child

Native elements receive value snapshots. Capitalized React components receive
atom and scope references so that the child can subscribe independently.

```tsx
function Editor({ title }: { title: typeof pageTitle }) {
  return <input value={title} onChange={event => title.next(event.target.value)} />;
}

const pageTitle = atom('Draft');

export function Page() {
  return <Editor title={pageTitle} />;
}
```

`atomRef(source)` is the default explicit way to pass the source object rather
than its value. Use it for custom elements, third-party components, and any
boundary the compiler cannot prove; a bare atom remains an implicit shorthand
only at capitalized React component boundaries.

Compiled handlers and derived formulas lower an atom argument when the
parameter expects a value. A call argument keeps the atom when the parameter is
typed as a Streamix source (`Readable`, `Writable`, `DependencySource`) or the
call is a known source API such as `pipe(source)`, `read(source)`, or
`useWritable(source)`.

```tsx
// Explicit transport across an unproven boundary.
return <third-party-editor source={atomRef(pageTitle)} />;
```

### Attribute spreads and `ref`

A JSX spread places an object's properties on the element, so atom reads inside
it are value reads. The compiler subscribes to the source and spreads its
current value on intrinsic elements and components alike:

```tsx
const attrs = atom({ title: 'Draft', 'aria-label': 'Title' });
return <input {...attrs} />;
```

`ref` is different: React reserves it for a ref object or callback. Passing an
numeric atom value there is a compile error. An atom that holds a compatible
ref object or callback can drive the `ref` prop reactively.

## What React receives

The compiler leaves the Streamix source itself in your component and adds the
React bridge only where JSX needs a value. Derived callbacks and event handlers
still work with raw Streamix sources, while rendering has React-owned
subscriptions.

```tsx
// Authored
const count = atom(0);
return <button onClick={() => count++}>{count}</button>;
```

```tsx
// Conceptual generated shape
const __value = useStreamixSource(count, 'count');
return <button onClick={() => count.next(count.value + 1)}>{__value}</button>;
```

The exact identifiers are compiler internals. The guarantees are that a
subscription starts only after commit, shares safely between consumers, and is
released after its final consumer leaves.

## Components and explicit APIs

The compiler tracks `.value` and `['value']` in render expressions when the
component boundary is visible through JSX or a React wrapper. Plain function
calls read snapshots. Use `useAtomValue(source)` for a JSX-free component whose
render boundary is outside the transformed file.

Function components, `memo`, `forwardRef`, recognized aliases, capitalized
application wrappers, named classes, and anonymous `export default class`
components can be adopted. Class adoption creates a private function wrapper
that owns subscriptions and passes snapshots to a private inner class.

For code outside compiler-recognized JSX, use the runtime APIs:

```tsx
const [value, setValue] = useWritable(counter);
setValue(previous => previous + 1);

const current = useAtomValue(counter);
write(counter, current + 1);
```

Use `read` and `write` in timers, service callbacks, dynamic paths, and other
non-React code. A wrapper callback that might execute outside React is also an
explicit boundary.

Arithmetic and direct arguments to `console.log` read the current atom value
when a `useMemo`, `useEffect`, or `useCallback` callback runs. For example,
`useEffect(() => console.log(count), [])` reads `count.value` when React runs
the effect. React still uses the dependency list you wrote. Use
`useAtomValue(count)` at component scope to make the rendered value an effect
dependency, or `atomRef(count)` to log the source itself.

In a function component's event handler, both `const` and `let` bindings to
writable atoms support `count++` and `count = count + 1`. A field assignment
such as `onClick={() => form.contact.name = 'Ada'}` publishes a new atom value.
The write copies the plain objects along the path, preserves untouched fields,
and evaluates to the assigned value.

Class-component adapters subscribe through a generated wrapper. Their JSX
reads use render snapshots, so atom writes must be explicit: use
`count.next(value)` rather than `count = value` or `count++`. The compiler
reports implicit class writes and leaves their targets intact. Function
components continue to support assignment lowering.

## Rejected at build time

Assume `count` is a writable atom, `total` is a derived atom, and `form` is an
atom holding an object with a `name` field.

| Rejected code | Why it fails | Supported form |
| --- | --- | --- |
| `derived(async () => await load())` | An `async` callback returns a promise. `derived()` rejects promise-returning callbacks. | Use `flow()` for async work. |
| `<button onClick={() => total++}>Add</button>` | The increment tries to write to a derived atom, which has no setter. | Update a writable atom that `total` depends on. |
| `if (visible) { const count = atom(0); return <span>{count}</span>; }` inside a component | The generated hooks would run only when the branch is taken. React requires a stable hook order. | Declare the atom before the conditional or move the branch into its own component. |
| `onClick={() => form.value.name = 'Ada'}` | Writing through `.value` would mutate the current snapshot without publishing a replacement. | Use `form.name = 'Ada'` in the handler for a plain-object atom, or call `form.set()` with a replacement object. |
| `<div ref={count} />` with a numeric atom | A number cannot serve as a native React ref. | Pass a compatible ref object, callback, or atom holding one. |

## DevTools

`StreamixDevtools` is an opt-in panel for reactive reads, subscriptions,
writes, unsubscriptions, and committed renders:

```tsx
import { StreamixDevtools } from '@epikodelabs/streamix/react';

<StreamixDevtools />
```

It renders only when the bundler marks the build as development
(`import.meta.env.DEV`); production bundles and bundler-less ESM stay clean.

## Activity, resources, and SSR

Strict Mode effect replay is handled by the runtime. For React Activity or
Offscreen trees whose sources must survive hiding, place a
`StreamixLifetimeProvider` around the hidden tree with a parent-owned
`createStreamixLifetime()` and dispose that lifetime when the feature ends.

Use `createResource()` and preload before render for initial Suspense. Use
`useResource(loader, dependencies)` for post-commit loading, including every
loader input in `dependencies`. For SSR, render `renderAtomSnapshotScript()`
on the server and call `hydrateAtomSnapshotFromDocument()` before hydration.
Completed flows contribute their final cached emission, including an emitted
`undefined`. Sources that are pending, failed, or completed without emitting
are omitted.

`useResource` survives Strict Mode's development effect replay. It is not a
replacement for a route loader when the first render itself must suspend: use a
preloaded resource for that case.

## Editor and Angular-hosted builds

Add `@epikodelabs/streamix/react/editor/tsserver` to TypeScript server plugins
for atom-aware diagnostics; the production compiler remains authoritative.

For Angular-hosted builds, configure
`@epikodelabs/streamix/react/builder:application`. It mirrors transformed
source to `.angular/.streamix/<app>/src` and delegates to an Angular target. In
a source checkout, run `npm run build` before starting that builder.

### Troubleshooting

- JSX shows an atom object: confirm `sx()` runs before the React plugin and the
  file is included by the Vite plugin.
- For a compiler error, check [Rejected at build time](#rejected-at-build-time)
  for the supported form.
- Architect cannot find the builder: run `npm run build` in this repository or
  install a package release containing `react/builder/package.json`.
- The editor disagrees with a build: restart the TypeScript server, then trust
  the production compiler's diagnostic and emitted output.

## Where to go from here

[Atoms and Scopes](./ATOMS.md) covers the core model the compiler consumes:
derived values, flows, transactions, operators, and the full scope API.
