# Getting started with Streamix and Angular

Streamix compiles supported Angular template bindings into direct DOM updates
backed by Streamix subscriptions. Angular still owns components, dependency
injection, and ordinary Angular template features.

## 1. Install

Install Streamix beside the Angular packages your application already uses:

```sh
npm install @epikodelabs/streamix @angular/core @angular/common
npm install -D typescript @angular/cli @angular/language-service
```

Streamix requires Angular 20 or newer and TypeScript 5.9.3 or newer. The
compiled-template runtime, the builder, and the editor plugin ship in the same
package; there is nothing else to install.

## 2. Configure the builder

The builder creates a virtual compiled source tree and delegates to your normal
Angular target. Authored files are never modified.

```json
{
  "build": {
    "builder": "@epikodelabs/streamix/angular/builder:application",
    "options": {
      "delegateTarget": "your-app:application",
      "sourceRoot": "projects/your-app/src"
    }
  }
}
```

It compiles static inline templates and literal `templateUrl` files. Without
the builder, Streamix code works normally but templates are not adopted.

### Zone.js applications

If the application uses Zone.js, add the Streamix scheduler provider once so
compiled bindings update frames outside Angular's zone:

```ts
import { provideSxZoneScheduling } from '@epikodelabs/streamix/angular';

export const appConfig = {
  providers: [provideSxZoneScheduling()],
};
```

Zoneless applications need no provider. A Zone.js application that skips this
provider still works; the scheduler warns once at startup so the setting is
never missed silently.

## 3. Create an atom

Declare an atom as a normal component field. Supported template bindings read
its current value; class code still sees the source object.

```ts
import { Component } from '@angular/core';
import { atom, derived, scope } from '@epikodelabs/streamix';

@Component({
  standalone: true,
  template: `<p>{{ status }}</p><button (click)="save()">Save</button>`,
})
export class SaveButtonComponent {
  readonly status = atom('Draft');

  save(): void {
    this.status.set('Saved');
  }
}
```

Derived values remain ordinary Streamix sources in class code and are read as
values in an adopted template:

```ts
readonly quantity = atom(2);
readonly price = atom(8);
readonly total = derived(() => this.quantity * this.price);
```

A named `derived()` callback can use the same arithmetic syntax.

```ts
const count = atom(2);
const compute = () => count * 2;
const doubled = derived(compute);
```

Multiplication uses the number stored in `count`. The compiler rewrites
`count * 2` to `count.value * 2`, and `derived()` tracks that read.
The same rewrite applies if other code also calls `compute()`. In a shared
function, use an explicit `.value` read when the expression could use either
the atom or its value, such as `{ count: count.value }`.

```html
<output>{{ total }}</output>
```

Assigning to a writable atom in an event handler updates the atom. With a
writable `count` field and a component method `run`, the second button stores
`2` in `count` and passes `2` to `run`.

```html
<button (click)="status = 'Saved'">Save</button>
<button (click)="run(count = 2)">Set count</button>
```

A field assignment such as `(click)="form.contact.name = 'Ada'"` publishes a
new value of the writable `form` atom. The compiler copies the plain objects
along the path, keeps untouched fields, and returns the assigned value.

`afterNextRender(() => console.log(this.count))` logs the atom's current value
when Angular runs the callback. The same snapshot read works in `effect()`
callbacks, whose scheduling still follows Angular signal dependencies.

## 4. Group fields with a scope

Use a scope for related writable fields. Template reads see field values and
supported assignments become Streamix writes.

```ts
readonly profile = scope({ name: 'Ada', subscribed: true });
```

```html
<input [(value)]="profile.name">
<button (click)="profile.subscribed = !profile.subscribed">
  Toggle subscription
</button>
```

Nested scope objects are traversed to their atom leaves: reading
`{{ profile.address.city }}` subscribes to
`profile.get('address').get('city')`, and a two-way binding writes back through
`profile.get('address').set('city', ...)`. `method(...)` members are callable
actions, not sources, so `(click)="profile.toggle()"` stays an ordinary method
call.

Keep reactive sources as ordinary component fields. The compiler cannot safely
observe replacement through accessor-backed fields.

A `scope(...)` created as an instance-field initializer or assigned to a field
in the constructor, `ngOnChanges`, or `ngOnInit` is component-owned: the
generated view disposes it when the component is destroyed, including when
Angular tears down the server platform after SSR. Scopes created later in
methods are also disposed with the component, but only creations that run
before `ngAfterViewInit` supply member paths for compiled template bindings.
Components whose template metadata is computed at runtime still install this
cleanup. Module-level and static scopes are left alone because their lifetime
is wider than one component.

## 5. Use reactive template bindings

The compiler adopts interpolation; safe native property, attribute, class, and
style bindings; supported DOM events and two-way bindings; and compiler-owned
`@if` and keyed `@for` blocks.

```html
@for (row of model.items; track row.id) {
  <li [title]="row.name + model.suffix"
      [class.active]="row.enabled && model.active">
    {{ row.price * model.rate }}
  </li>
}
```

A `track` expression can also read a component atom. Angular reevaluates the
keys when that atom changes, even if the collection stays the same.

For direct bindings, a per-view binding table writes the initial value and
coalesces later emissions into frames. When a template uses Angular features
such as pipes, `@let`, `@defer`, content projection, or sanitized bindings, Angular
evaluates the binding and the compiler connects its atom reads to Angular
change detection. Both paths release subscriptions when Angular destroys the
component and follow replacement of a source field.

### Pass a source to a child

Bindings read atom values by default. To pass the source object itself, wrap
the field with `atomRef(...)`:

```html
<app-summary [model]="atomRef(form)"></app-summary>
```

`atomRef` is the default explicit atom transport. A scope member passes its
backing atom, so `[model]="atomRef(profile.name)"` passes
`profile.get('name')`. The compiler adds the class member Angular templates
need. Use an explicit `.value` read when you want the current value instead.

Script-side `derived()` formulas follow the same distinction: source-expecting
arguments such as `pipe(count)` keep the atom, while value arguments are
lowered. Template expressions and user-defined formula parameters have no
resolved type information, so use `atomRef` there for atom transport.

### Mixing atoms and plain values

Standalone atoms and scope fields can be combined with plain component values,
operators, and literal text in the same interpolation:

```html
<p>{{ label }}: {{ count }} / {{ model.total * multiplier }}</p>
<p title="{{ label }}: {{ count }}">Count: {{ count }} {{ unit }}</p>
```

The compiler subscribes to the atoms used by each binding. Plain values such as
`label`, `multiplier`, and `unit` are sampled initially and again when an atom
in that binding emits. Changing a plain value alone does not schedule a Streamix
update. These text updates work in zoneless apps without a change-detection pass.
Plain-only interpolations remain Angular-owned. A binding that uses an Angular
pipe or sanitizer follows Angular's normal rendering rules and updates when
its atoms emit.

The direct style writers accept trusted CSS values. They reject known
resource-bearing properties (including vendor-prefixed aliases) and custom
properties, which can feed those properties through `var()`. Use an
Angular-owned binding with trusted CSS when you need those styles.

### What is generated

The compiler preserves the component field and emits a per-view binding table.
Conceptually, an interpolation becomes a source subscription plus a DOM writer:

```ts
// Authored component field
readonly status = atom('Draft');

// Conceptual generated setup
table.bind(0, ctx.status, value => text.data = String(value));
```

The setup is compiler output, not an API to hand-author. Angular's `DestroyRef`
destroys it with the component; source replacement triggers a clean rebind.

## Rejected at build time

Assume `count` is a writable atom and `total` is a derived atom.

| Rejected code | Why it fails | Supported form |
| --- | --- | --- |
| `derived(async () => await load())` | An `async` callback returns a promise. `derived()` rejects promise-returning callbacks. | Use `flow()` for async work. |
| `(click)="total = 2"` or `[(value)]="total"` | `total` gets its value from a formula. Both expressions attempt a write, and a derived atom has no setter. | Update a writable atom that `total` depends on. |
| `(click)="form.value.name = 'Ada'"` | Writing through `.value` would mutate the current snapshot without publishing a replacement. | Use `(click)="form.name = 'Ada'"` for a writable plain-object atom. |
| `<div [(innerHTML)]="count"></div>` | A native `div` has an `innerHTML` property but emits no `innerHTMLChange` event for Angular's write-back binding. | Use a one-way binding for the displayed content and a separate input event to update the atom. |

## SSR and editor support

Lowered Streamix `@if` and `@for` blocks render hydration markers on the server
and populate after browser hydration. Keep SEO-critical first-paint content in
ordinary Angular-rendered regions.

There is no separate snapshot serialization API: compiled bindings render the
source's current synchronous state.

- An initialized atom renders its current value.
- A pending or unavailable source renders empty text and omits boolean attributes.
- A source that completed successfully renders its retained value, including
  after disposal.
- An errored source is reported through Angular's `ErrorHandler` and its
  template position renders empty; stale values are never serialized. Start
  async work before rendering when the first paint needs its result.

Install `@angular/language-service` and configure the Streamix editor plugin:

```json
{
  "compilerOptions": {
    "plugins": [
      { "name": "@epikodelabs/streamix/angular/editor/tsserver" }
    ]
  }
}
```

Restart the TypeScript server after changing plugin settings. The editor helps
with directly imported atom fields in backtick inline templates. Use explicit
`.value` reads if the editor flags an atom read in another template form.
Follow the build diagnostics for template ownership and write safety.

### Imperative bindings and trust

The exported `bindProperty`, `bindAttribute`, `bindStyle`, and class-map
helpers write raw DOM state and do **not** run Angular's sanitizer. HTML- and
URL-bearing sinks (`innerHTML`, `outerHTML`, `srcdoc`, `href`, `src`,
`srcset`, `formaction`, `action`) are refused unless `{ unsafe: true }` is
passed. Only opt in for values that never contain attacker-controlled markup
or URLs; prefer `bindText` or a safe property/attribute for everything else.
Compiled templates keep these sinks under Angular's sanitizer and subscribe
their atom reads through Angular.

### Troubleshooting

- A template is not adopted: confirm the Streamix builder is the active target
  and the template is inline or a literal `templateUrl` under `sourceRoot`.
- For a rejected binding, check the [build-time rejection table](#rejected-at-build-time)
  for the corresponding explicit form.
- A list expression fails: check that each name refers to a declared template
  local or a component member.
- The editor accepts something the build rejects: restart TypeScript if needed,
  but treat the build compiler as authoritative for ownership and write safety.

## DevTools

`StreamixDevtools` is an opt-in panel showing subscriptions, writes, and
cleanup from the compiled binding table — the same shared trace the React and
Vue panels render:

```ts
import { Component } from '@angular/core';
import { StreamixDevtools } from '@epikodelabs/streamix/angular';

@Component({
  selector: 'app-shell',
  standalone: true,
  imports: [StreamixDevtools],
  template: `
    <streamix-devtools></streamix-devtools>
    <!-- rest of the application -->
  `,
})
export class AppShellComponent {}
```

The panel renders outside Angular change detection — it builds its own DOM and
updates on store notifications — and renders nothing in production builds
(`import.meta.env.DEV`) or on the server.

## Where to go from here

[Atoms and Scopes](./ATOMS.md) covers the core model these templates consume:
derived values, flows, transactions, operators, and the full scope API.
