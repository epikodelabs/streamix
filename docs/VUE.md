# Getting started with Streamix and Vue

Streamix adopts declarations in `<script setup>` and exposes them as ordinary
Vue template values. State remains in Streamix; generated Vue bridges provide
the subscriptions and cleanup.

## 1. Install

```sh
npm install @epikodelabs/streamix vue
npm install -D typescript vite @vitejs/plugin-vue
```

The compiler, Vite plugin, Volar integration, and Angular-hosted builder are
subpaths of the same Streamix package. Streamix requires Vue 3.4 or newer and
TypeScript 5.9.3 or newer.

## 2. Configure Vite

Place Streamix before Vue so the SFC compiler runs first.

```ts
// vite.config.ts
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';
import { sxVue } from '@epikodelabs/streamix/vue/vite';

export default defineConfig({ plugins: [sxVue(), vue()] });
```

## 3. Create an atom

Declare Streamix state in `<script setup>`. The template reads the atom as a
value and can use it with `v-model`.

```vue
<script setup lang="ts">
import { atom } from '@epikodelabs/streamix';

const count = atom(0);
</script>

<template>
  <input v-model="count" type="number">
  <button @click="count++">{{ count }}</button>
</template>
```

The compiler emits a `useWritable(count)` bridge. Vue owns the bridge lifetime;
Streamix remains the sole owner of the value and notifications.

## 4. Group editable fields in a scope

Use a scope for related fields. Scope-field reads, assignments, and supported
`v-model` bindings are lowered to Streamix reads and writes.

```vue
<script setup lang="ts">
import { scope } from '@epikodelabs/streamix';

const profile = scope({ name: 'Ada', subscribed: true });

function setSubscribed(event: Event) {
  if (event.currentTarget instanceof HTMLInputElement) {
    profile.set('subscribed', event.currentTarget.checked);
  }
}
</script>

<template>
  <input v-model="profile.name">
  <label>
    <input type="checkbox" :checked="profile.subscribed" @change="setSubscribed">
    Subscribe
  </label>
</template>
```

For a writable plain-object atom, `@click="form.contact.name = 'Ada'"`
publishes a new object. It copies the plain objects along the path, keeps
untouched fields, and returns the assigned value. From script, you can replace
the whole object explicitly.

```ts
import { read, write } from '@epikodelabs/streamix/vue';

write(form, { ...read(form), name: 'Grace' });
```

Chained scope assignments publish every target from right to left and evaluate
the right-hand value once. The expression still evaluates to the assigned
value.

```vue
<button @click="state.count = state.value = 1">Sync</button>
```

## 5. Derive values

```vue
<script setup lang="ts">
import { atom, derived } from '@epikodelabs/streamix';

const count = atom(2);
const doubled = derived(() => count * 2);
const label = derived(() => `${count} clicks`);
</script>

<template>{{ doubled }} — {{ label }}</template>
```

The Vue compiler turns direct atom references inside `derived` callbacks into
tracked value reads, such as `count.value`.

## What the compiler adopts

Interpolation, bindings, `v-text`, `v-html`, supported events, and supported
`v-model` reads use generated bridges. Atoms become writable bridges; derived
values and flows become read-only bridges; each scope field the template uses
gets its own bridge.

Vue's generated bridges refresh native class and style bindings when a source
emits the same object again. Replace class and style maps when sharing updates
with Angular or React compiled bindings, which compare object identity.

Vue owns `v-html` rendering. Pass trusted HTML to this directive.

The compiler classifies scope members before bridging them. Nested scope
objects are traversed to their atom leaves (`{{ state.profile.name }}` bridges
`state.get('profile').get('name')`), while `method(...)` members stay ordinary
method calls (`@click="state.increment()"`) and are never treated as sources.
A member the compiler cannot classify is rejected instead of guessed.

The generated bridges subscribe inside the component effect scope, unsubscribe
on unmount, and dispose compiler-owned scopes. During server rendering Vue
never stops component effect scopes, so the bridges also register with the SSR
render context and are released when `renderToString` (or a streaming render)
finishes. Do not manually retain a generated bridge.

### Generated bridge model

The compiler keeps authored sources intact and adds Vue-facing bridge names:

```ts
// Authored
const count = atom(0);

// Conceptual generated bridge
const __streamix_count = useWritable(count);
```

The template reads `__streamix_count` internally, while authored script continues to
use the raw `count` atom. Generated names are implementation details; do not
import or reference them directly.

## Explicit bridges and boundaries

For code the compiler cannot discover, use the Vue runtime APIs in `setup()` or
an active `effectScope()`:

```ts
const message = useIterable(messages(), 'Waiting');
```

`useIterable`, `useWritable`, and `useScope` throw before allocating anything
outside a Vue effect scope. For intentional manual ownership, use a bridge and
dispose it yourself.

```ts
// Wrong: no active Vue effect scope, so this throws instead of leaking.
const value = useIterable(messages(), 'Waiting');
```

```ts
const bridge = createIterableBridge(messages(), 'Waiting');
// bridge.ref.value
bridge.dispose();
```

Use `read`, `write`, and `atomRef` in timers, third-party callbacks, dynamic
paths, and other code outside Vue's tracked setup/render path.

`atomRef(source)` is the default explicit atom transport: it passes the source
object itself, while `read(source)` and `.value` read values. The template and
formula compilers also keep the atom in arguments of source APIs such as
`pipe(source)` or `useWritable(source)`; other call arguments are values. The
Vue compiler does not run a full type checker, so user-defined methods with
source-typed parameters still need `atomRef`. Inside `atomRef`, scope members
pass the backing atom such as `model.get('count')`:

```vue
<button @click="register(atomRef(status))">Register</button>
```

`onMounted(() => console.log(count))` logs the atom's current value when the
component mounts. The same snapshot read works in `watchEffect()` callbacks.
Read a Vue ref from `useIterable(count)` inside the watcher to track atom updates.

## Rejected at build time

Assume `total` is a derived atom, `form` is an atom holding an object with a
`name` field, and `profile` and `state` are scopes with writable fields.

| Rejected code | Why it fails | Supported form |
| --- | --- | --- |
| `derived(async () => await load())` | An `async` callback returns a promise. `derived()` rejects promise-returning callbacks. | Use `flow()` for async work. |
| `<input v-model="total">` or `@click="total++"` | Both expressions try to write to a derived atom, which has no setter. | Update a writable atom that `total` depends on. |
| `<input v-model="form.name">` | `v-model` has no write-back mapping for a field inside an object-valued atom. | Make `name` a scope field or use `:value="form.name"` with an `@input` handler that publishes the change. |
| `@click="form.value.name = 'Ada'"` | Writing through `.value` would mutate the current snapshot without publishing a replacement. | Use `@click="form.name = 'Ada'"` for a writable plain-object atom. |
| `<input type="checkbox" v-model="profile.subscribed">` | Streamix's native `v-model` lowering for scope fields has no checkbox mapping. | Bind `:checked="profile.subscribed"` and write the checked value in an `@change` handler. |
| `<input v-model="profile.name" @input="onInput">` | The compiled scope binding already uses `@input` for write-back. | Use `v-model` on its own, or use `:value` and one `@input` handler that updates the scope. |

## DevTools

`StreamixDevtools` is an opt-in panel showing reads, subscriptions, writes,
unsubscriptions, and cleanup from the generated bridges:

```vue
<script setup lang="ts">
import { StreamixDevtools } from '@epikodelabs/streamix/vue';
</script>

<template>
  <StreamixDevtools />
</template>
```

It renders only in development builds (`import.meta.env.DEV`); production
bundles render nothing and allocate no trace subscription. Server rendering
keeps a stable empty panel and skips the per-request listener.

Custom integrations can call `useStreamixDevtoolsEvents()` inside `setup()` or
an active `effectScope()`. Outside Vue ownership, use
`createStreamixDevtoolsEventsBridge()` and call `dispose()` when the owner
ends.

## SSR, editor, and hosted builds

For SSR, render `renderAtomSnapshotScript()` on the server and call
`hydrateAtomSnapshotFromDocument()` before mounting. Vue controls loading UI
through async setup and `<Suspense>`; Streamix provides values and flows.

Configure `@epikodelabs/streamix/vue/editor/tsserver` in
`vueCompilerOptions.plugins` for Volar-aware shorthand diagnostics. The SFC
compiler remains authoritative.

The Angular-hosted builder transforms `.vue` files into
`.angular/.streamix/<app>/src` before delegating to a Vue-capable Architect
target. Use it when an Angular workspace hosts the Vue application.

The generated virtual tree is already transformed, so the hosted app's
`vite.config.ts` must not include `sxVue()`; the plugin only compiles authored
SFCs. The hosted builder removes it with a warning if present. Configure
`introspection` and `watch` on the builder target rather than in the delegate
config.

### Troubleshooting

- A template shows an atom object: ensure `sxVue()` runs before `vue()` and the
  file is a compiled `.vue` SFC.
- `useIterable` throws: call it in `setup()` / `effectScope().run()`, or use a
  manually owned `createIterableBridge`.
- For a compiler error, check [Rejected at build time](#rejected-at-build-time)
  for the supported form.
- Editor diagnostics differ from a build: restart Volar and trust the SFC
  compiler's output and diagnostics.

## Where to go from here

[Atoms and Scopes](./ATOMS.md) covers the core model the compiler adopts:
derived values, flows, transactions, operators, and the full scope API.
