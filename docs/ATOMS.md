# Atoms and Scopes

Atoms are **streamix**'s primitive for live, reactive values. The `atom()`, `derived()`, and `flow()` functions all produce individual atoms. **Scopes** organize these atoms into disposable, reactive object graphs with computed fields, methods, and lifecycle boundaries.

---

## 1. Atoms in Depth

An atom is a reactive value that you can read from synchronously, subscribe to for updates, consume as an async iterable, or pipe through operators.

### The Core Readable Interface

Every value produced by `atom`, `derived`, `flow`, or `pipe` is a `Readable<T>`:

```ts
interface Readable<T> {
  readonly type: "atom";
  readonly value: T;
  readonly safeValue: T | undefined;
  readonly previous: T | undefined;
  readonly hasValue: boolean;
  peek(): T | undefined;
  valueOr<F>(fallback: F): T | F;
  readonly disposed: boolean;
  readonly dirty: boolean;   // True when reactive work is queued but not flushed yet
  readonly error?: any;      // Last error captured by this atom, if any
  subscribe(callback?: (current: T, previous: T) => void | Promise<void>): Subscription;
  onError(handler: (error: any) => void): Subscription;
  dispose(): void | Promise<void>;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}
```

| Read | Behavior |
| --- | --- |
| `.value` | Reads the current value and tracks the source in formulas. Throws `PendingAtomError` while waiting for a value outside formulas. Inside a formula, the pending read pauses evaluation until the source is ready. A failure or disposal also makes `.value` throw. |
| `.valueOr(fallback)` | Reads and tracks `.value`, including while the source is pending. Returns the fallback if the read would throw. An explicit `undefined` is returned as a real value. |
| `.hasValue` | Checks whether a value is cached, including an explicit `undefined` or a retained value after failure or disposal. |
| `.peek()` | Reads the cache without evaluating a lazy derived or tracking a dependency. `.hasValue` is also a cache probe. |
| `.safeValue` | Reads the value or returns the last retained value after failure or disposal. A pending source returns `undefined`. |

Call the returned `Subscription` to unsubscribe. Calling `dispose()` stops delivery immediately. Await it to wait for resource cleanup and observe cleanup failures reported by the producer. Repeated calls on a Streamix atom share the same teardown.

A producer's iterator can ignore cancellation or leave its `return()` pending. Use `await disposeAsync(source, { signal })` to limit how long the caller waits. Aborting that signal rejects with its reason while the atom stays disposed and cleanup can continue in the background.

Scopes also return a teardown promise from `dispose()`. It settles after owned atoms, nested scopes, and registered cleanup hooks settle.

Framework unmount methods start Streamix cleanup synchronously. Applications that need to wait for cleanup can use the following completion points.

- **Angular** · After destroying a compiled view or application, await `waitForDisposal(componentInstance)` or `waitForDisposal(appRef)`.
- **React** · Unmount the tree under a `StreamixLifetimeProvider` and await `lifetime.dispose()` to drain its owned resources and pending subscription cleanup.
- **Vue** · After unmounting an app or stopping an effect scope, await `waitForDisposal(app)` or `waitForDisposal(effectScope)`. A manually owned iterable bridge returns a promise from `dispose()`.

For server renders, await `waitForDisposal(appRef)` after Angular rendering or `waitForDisposal(context)` after Vue rendering with an explicit SSR context. Import `waitForDisposal` from `@epikodelabs/streamix`.

> **Note:** `derived()` and `flow()` return `Readable<T>`. `Writable<T>` extends `Readable<T>` with mutation methods: `.next(value)`, its alias `.set(value)`, `.fail(error, { terminate?: boolean })` to enter an error state, and optional `.recover()` / `.clearError()` to leave a recoverable error state. `atom()` returns `Atom<T>`, which is both `Readable<T>` and `Writable<T>`.

Subscriptions are **stateful**. If a non-disposed atom already has a current value, `subscribe()` synchronously delivers that value once before future emissions. This applies to writable atoms, derived atoms, and flows. A disposed writable, derived, or flow atom returns a no-op subscription instead. An atom or flow that has not produced a value yet stays silent until its first real emission; no placeholder `undefined` is invented. Explicit state is still state, so `atom(undefined)` does replay `undefined`.

```ts
const count = atom(3);
count.subscribe(value => console.log(value)); // 3 immediately

const pending = atom<number>();
pending.subscribe(value => console.log(value)); // nothing yet
pending.next(4);                                // 4
```

To render a fallback before the first emission and react to future updates,
read through `valueOr()` in a derived formula. Use the resulting derived value
in an Angular, React, or Vue view.

```ts
const score = atom<number>();
const label = derived(() => `Score: ${score.valueOr('waiting')}`);
// label.value is 'Score: waiting'
score.set(12);
// label.value is 'Score: 12'
```

Errors surface through `onError` handlers rather than one-off `try/catch` around reads. Creation options tune the error and leak behavior:

```ts
const status = atom("idle", {
  onError: handler,          // receives producer / formula failures
  terminateOnError: false,   // true disposes the atom after an error instead of staying recoverable
  propagateErrors: false,    // true invalidates dependents after handlers run
  maxSubscribers: 1000,      // hard limit: subscribe() throws once this many are active
});
```

The `onError` option observes producer/formula failures on writable atoms and flows. `atom.onError(handler)` observers additionally see subscriber-callback failures. `derived()` records errors and reports them through `atom.onError()` observers; `propagateErrors` applies to writable atoms.

---

### Three Core Atom Types

#### A. Writable Atoms (`atom`)

These are your primary state sources, holding a single piece of mutable state.

```ts
const count = atom(0);
count.next(42);
console.log(count.value); // 42
```

`atom<T>()` starts pending. Pass a value for an immediate initial state, including `atom(undefined)` when `undefined` is intentional. Atoms propagate every write immediately. Use `transaction()` when several writes must become one reactive state transition (see [Explicit Transactions](#6-explicit-transactions)).

#### B. Derived Atoms (`derived`)

These represent computed values that automatically recalculate when their dependencies update:

```ts
const fullName = derived(() => `${firstName} ${lastName}`);
```

The Streamix [Angular](./ANGULAR.md), [React](./REACT.md), and [Vue](./VUE.md)
compilers turn direct atom references in derived callbacks into tracked value
reads. This short form is only available through the Streamix builders —
the Angular builder and the React/Vue build tooling run the compilers as part
of the build. Stock tooling (a plain `ng build`, a `vite build` without the
Streamix plugin) does not lower it, so in plain TypeScript use the callback's
callable reader instead:

```ts
const fullName = derived(self => `${self(firstName)} ${self(lastName)}`);
```

Outside compiled value expressions, atom variables remain source objects.
Use `.value` for explicit runtime snapshots; passing an atom to `pipe()`,
`subscribe()`, or another source-consuming API keeps the source itself. The
framework compilers apply the same distinction inside compiled formulas and
handlers: value positions such as arithmetic and rendered text read the atom's
value, while arguments of source APIs (`pipe()`, `useWritable()`, `atomRef()`,
…) keep the atom. When the compiler can resolve types, a parameter typed as a
Streamix source (`Readable`, `Writable`, `DependencySource`) also keeps the
atom. At an untyped template boundary, use the framework's `atomRef(source)`
helper as the default explicit atom transport; bare template reads, `read()`,
and `.value` read values.

`derived()` runs synchronously. A generator formula can yield atoms and return a value. Use `flow()` for async work and cancellation.

Derived nodes are demand-aware. A formula with no value subscribers and no
demanded downstream derived keeps its dependency edges but is not eagerly
recomputed after upstream writes. A later `.value` read or a new subscriber
recomputes it exactly once on demand. Chains that are actually observed still
settle once per write in dependency-depth order, and dormant branches of a
diamond are skipped.

#### C. Flow Atoms (`flow`)

Flows wrap async generators, standard iterables, or stream factories. Flows respect cooperative cancellation via an `AbortSignal`. Successful source completion releases the producer without disposing the atom; explicit disposal cancels any remaining work and releases its observers.

Producer completion and atom disposal are separate:

- After successful completion, `.value`, `.safeValue`, and `.previous` remain available, and `.disposed` stays `false`.
- Existing iterators drain buffered values and finish. A later iterator replays the final value once, then finishes; an empty completed source yields nothing.
- Callback subscriptions keep their handles. Later subscriptions receive the final value without restarting the producer.
- Unsubscribing after successful completion does not dispose the retained atom. Dispose it explicitly, or dispose its owning scope, when the state is no longer needed.
- Source failures retain the existing error policy: `.value` throws, and `terminateOnError: true` disposes the atom.

An empty completed source settles its scope's initial loading without inventing a value. Writable atoms without an initial value remain pending until they emit or are disposed.

```ts
const ticks = flow(async function* (signal) {
  while (!signal?.aborted) {
    yield Date.now();
    await sleep(1000);
  }
});
```

The source can also be a plain iterable, or an existing atom (whose last value seeds the flow):

```ts
const fromIterable = flow([1, 2, 3]);
const mirrored = flow(someAtom);
```

For one-shot async recomputation, model it as a flow explicitly:

```ts
const total = flow(async function* () {
  const rates = await loadRates();
  yield price.value * rates.tax + tax.value;
});
```

Delivery mode is explicit for sequences where the distinction matters:

```ts
const positions = flow(pointerPositions(), { mode: "analog" }); // latest pending value matters
const clicks = flow(clickEvents(), { mode: "discrete" });       // every event matters
```

`mode` defaults to `"discrete"`. `onError`, `terminateOnError`, and `maxSubscribers` apply to flows as well; `propagateErrors` is wired for writable atoms only.

---

## 2. Composing Atoms

`pipe()` combines one source with operators into a new atom, and a factory layer builds multi-source topologies. Operators are plain functions: `map`, `filter`, `scan`, `debounce`, `distinctUntilChanged`, `takeUntil`, `switchMap`, `withLatestFrom`, `catchError`, and dozens more. `retry()` is a standalone flow factory.

Returning a `concatMap`, `exhaustMap`, `mergeMap`, or `switchMap` iterator stops delivery and waits for in-flight projection promises so it can close any async iterator they produce. Make sure those promises can settle during shutdown. A `switchMap` replacement can start delivering while the previous projection is still cleaning up.

The last consumer of `share` or `shareReplay` waits for the shared upstream iterator to close. `handoff` reports cleanup failures on cancellation and completion. With `using`, set `awaitSupersededOnCompletion: true` when superseded resources still depend on the owning session.

```ts
import { atom, pipe, map, filter, scan, merge } from "@epikodelabs/streamix";

const count = atom(1);

const doubledEvens = pipe(
  count,
  map((value: number) => value * 2),
  filter((value: number) => value % 4 === 0),
);

const total = pipe(count, scan((sum, value) => sum + value, 0));

const either = merge(count, doubledEvens); // one atom fed by both sources
```

Multi-source factories include `combineLatest`, `zip`, `race`, `concat`, `forkJoin`, `from`, `of`, `interval`, and `timer`. For one-shot reads, `firstValueFrom(atom)` and `lastValueFrom(atom)` return promises.

`pipe([a, b, c])` with an array of sources produces an atom of tuples, and the `AtomValue` helper extracts a piped atom's value type:

```ts
import { type AtomValue } from "@epikodelabs/streamix";

const combined = pipe([atom(1), atom("hello")]);
type CombinedValue = AtomValue<typeof combined>; // [number, string]
```

Atoms are also async iterable, so `for await (const value of count)` consumes emissions until the producer completes, the atom is disposed, or the loop breaks.

---

### Resource ownership with `using`

`using` acquires a resource when the first consumer attaches. Subscribers and one iterator share the session. After the last consumer cancels, Streamix closes the child iterator, disposes the session, and allows a later consumer to acquire a fresh session. Completion and failure are terminal.

```ts
const player = using({
  acquire: signal => openMediaSession(signal),
  stream: session => pipe(selectedVideo, handoff({
    awaitSupersededOnCompletion: true,
    prepare: (url, signal) => session.createPlayer(url, signal),
    ready: (player, signal) => player.waitUntilPlayable(signal),
    dispose: player => player.close(),
  })),
  dispose: session => session.close(),
});

const unsubscribe = player.subscribe(displayPlayer);
await unsubscribe();
```

Awaiting the last unsubscribe waits for player cleanup and session disposal. If stream execution and cleanup both fail, the reported `AggregateError` has the original stream error as its cause.

## 3. The Standard Scope Blueprint

In everyday development, almost every scope you build will follow this standard structural layout:

```ts
import { scope, method } from "@epikodelabs/streamix";

const taskManager = scope({
  // 1. Core State (Writable Atoms)
  filter: "all" as "all" | "completed" | "active",
  tasks: [
    { id: 1, text: "Buy milk", done: false },
    { id: 2, text: "Write docs", done: true },
  ],

  // 2. Computed State (Derived Atoms)
  // Standard computed values receive 'self' as their first argument.
  visibleTasks: (self: any) => {
    if (self.filter === "completed") return self.tasks.filter(t => t.done);
    if (self.filter === "active") return self.tasks.filter(t => !t.done);
    return self.tasks;
  },

  stats: (self: any) => {
    const total = self.tasks.length;
    const completed = self.tasks.filter(t => t.done).length;
    return { total, completed, remaining: total - completed };
  },

  // 3. Actions / Mutations (Imperative Methods)
  // Always wrap functions that mutate state in `method()` to keep them non-reactive.
  toggleTask: method((self: any, id: number) => {
    self.tasks = self.tasks.map(t => 
      t.id === id ? { ...t, done: !t.done } : t
    );
  }),

  addTask: method((self: any, text: string) => {
    const newId = self.tasks.length + 1;
    self.tasks = [...self.tasks, { id: newId, text, done: false }];
  })
});
```

### Understanding the Compiled Output

* **Direct Read/Write (`taskManager.filter`)**: Accessing a property reads the current value; assigning a value pushes it into the backing writable atom. The keyed alternatives are `taskManager.get("filter").value` for the value (`taskManager.get("filter")` on its own hands back the atom) and `taskManager.set("filter", "active")` for the write.
* **Dependency Tracking (`taskManager.visibleTasks`)**: Whenever the input atoms update, `visibleTasks` automatically recalculates. Read it as `taskManager.visibleTasks`.
* **Action Execution (`taskManager.addTask("...")`)**: Methods are called as standard imperative functions to safely execute side effects and mutations.
* **Built-in atoms (`taskManager.loading`, `taskManager.dirty`)**: Every scope owns `loading` and `dirty` atoms — whether any setup work is running, and whether reactive work is queued. These names are reserved; a shorthand definition for them is dropped with a warning, and the scope keeps its own atom.
* **Typing `self`**: TypeScript cannot infer `self` for you here. `method()` gives its callback's `self` no inference site (it always needs an annotation), and computed properties only infer `self` when the scope declares an explicit shape. Quick samples use `self: any`; for real code, prefer a shape interface — `scope<TaskManagerShape>(...)` infers `self` in computed properties, and `method((self: TaskManagerShape, id: number) => ...)` types your methods end to end.

### Named Scope Accessors

`scope.get("name")` returns the member's underlying atom and `scope.set("name", value)` pushes a value into it. The key and value are inferred from the scope definition, making these helpers useful for generated template bindings without exposing a `.refs` namespace. `scope.subscribeTo("name", callback)` subscribes to a member without touching the proxy:

```ts
// Subscribing to the underlying reactive atom (for stream operations)
const subscription = taskManager.subscribeTo("visibleTasks", tasks => {
  console.log("Tasks updated:", tasks);
});

// Reading the current value directly through the scope
console.log(taskManager.visibleTasks);
```

---

## 4. Crucial Best Practices for Daily Development

To keep your scopes predictable, highly performant, and bug-free, follow these core guidelines:

### Rule A: Treat All State as Immutable

When updating arrays or objects inside a scope's methods, **always set a new reference** instead of mutating the current value.

```ts
// ❌ WRONG: Mutating the array directly avoids the setter proxy. 
// Subscriptions and computed dependencies will NOT trigger!
taskManager.tasks.push({ id: 3, text: "New Task", done: false }); 

// ✅ CORRECT: Always assign a new reference
taskManager.tasks = [...taskManager.tasks, { id: 3, text: "New Task", done: false }];
```

### Rule B: Only Mutate State Inside Methods

Never mutate writable state inside a derived property (the computed formulas). Formulas must remain **pure, side-effect-free functions** that only read and compute data.

```ts
// ❌ WRONG: Writing to state inside a computed formula throws a TypeError at evaluation time!
const badScope = scope({
  count: 0,
  doubled: (self: any) => {
    self.count = self.count + 1; // Pure chaos
    return self.count * 2;
  }
});
```

---

## 5. Common Pitfalls & Traps

Beyond losing the execution context with the standard `this` keyword, watch out for these typical scoping mistakes:

### Trap #1: Defining "Dead" Non-Reactive Properties

If you write a standard function in your blueprint without wrapping it in `method()`, or if you don't accept `self` as the first argument, streamix won't know how to compile it. It will treat it as a static property.

```ts
// ❌ WRONG: Compiled as a static action on load. This will NOT reactively track 'query'.
const searchScope = scope({
  query: "",
  results() {
    return runSearch(this.query); 
  }
});
```

```ts
// ✅ CORRECT: Compiled as a reactive, derived computed atom.
const searchScope = scope({
  query: "",
  results: (self: any) => runSearch(self.query)
});
```

### Trap #2: Forgetting to Clean Up (Memory Leaks)

Scopes manage and cache active subscriptions to build their reactive trees. If you instantiate scopes dynamically (for example, inside a UI component or a short-lived request handler), you must dispose of them.

```ts
// In your component unmount or cleanup function:
taskManager.dispose();
```

### Trap #3: Expecting `method()` to Batch Its Writes

`method()` only marks a function as imperative — it does **not** group its assignments into one update. Wrap multi-write bodies in `transaction()`; see [Methods Do Not Auto-Batch](#methods-do-not-auto-batch).

---

## 6. Explicit Transactions

Atoms and scopes have one state propagation model: ordinary writes propagate immediately. When several synchronous writes form one logical state change, wrap them in `transaction()`.

With the default scheduler, `next()` and `set()` settle queued derived work
before returning. Consecutive writes remain separate transitions; diamond
dependencies publish only their settled result for each write. Iterator-backed
atoms settle each accepted emission before pulling the next value. Writes made
by subscribers during a flush join that drain, which finishes before the outer
write or transaction returns. Async subscriber callbacks are not awaited.
See [Scheduling and transactions](./RUNTIME.md#scheduling-and-transactions).

```ts
import { scope, transaction } from "@epikodelabs/streamix";

const uiState = scope({
  firstName: "Jane",
  lastName: "Doe",
  fullName: (self: any) => `${self.firstName} ${self.lastName}`
});

transaction(() => {
  uiState.firstName = "John";
  uiState.lastName = "Smith";
});
```

Without the wrapper, each assignment is its own transition: `fullName` recomputes twice, and its subscribers observe the intermediate `"John Doe"` snapshot. Wrapped in `transaction()`, both writes commit together and `fullName` recomputes exactly once.

### Semantics Inside the Callback

* **Reads are always current.** Writes are visible through `.value` (and plain scope properties) immediately. A `derived()` read mid-transaction recomputes on demand from the values written so far — reading never blocks or defers.
* **Delivery is deferred.** Subscriber callbacks and dependent `derived()` recomputation wait until the outermost transaction commits.
* **Writes to the same atom collapse.** Multiple writes to one atom produce a single subscriber notification carrying the final value.
* **Transactional notifications are state-based.** A transaction compares the committed value with the last notified value. Setting an equal primitive, writing the same object reference again, or changing and then restoring the value produces no subscriber notification. Direct writes outside a transaction are event-based and do notify subscribers even when the value is `Object.is`-equal. `derived()` values keep their own equality gate in both cases.
* **`previous` is captured once.** It keeps the value the atom had *before* the transaction started, not the value from the second-to-last write.
* **The return value passes through.** `transaction()` returns whatever the callback returns.

```ts
const a = atom(0);
const seen: Array<[number, number]> = [];
a.subscribe((current, previous) => seen.push([current, previous]));

transaction(() => {
  a.next(1);
  a.next(2);
  a.next(3);
  console.log(a.value); // 3 — reads see the latest write
});

console.log(seen);        // [[0, 0], [3, 0]] — current state, then one collapsed notification
console.log(a.previous);  // 0 — captured before the transaction began
```

### Nested Transactions Join the Outer Commit

An inner `transaction()` does not flush. Everything commits when the outermost callback returns, so helpers can open their own transactions without splitting the batch:

```ts
transaction(() => {
  a.set(1);
  transaction(() => {
    b.set(2);
  }); // nothing delivered here
}); // one commit: a and b land together
```

### Methods Do Not Auto-Batch

`method()` keeps a function imperative; it does not batch its writes. A method that assigns several properties still produces one transition per assignment:

```ts
// ❌ WRONG: two transitions — fullName recomputes twice
rename: method((self: any, first: string, last: string) => {
  self.firstName = first;
  self.lastName = last;
}),

// ✅ CORRECT: wrap multi-write method bodies in transaction()
rename: method((self: any, first: string, last: string) => {
  transaction(() => {
    self.firstName = first;
    self.lastName = last;
  });
}),
```

### Errors Commit, They Do Not Roll Back

Transactions are synchronous and have no rollback. If the callback throws, writes made before the throw are committed before the original error is rethrown. Validate inputs before writing, or plan for partial state in your error handling:

```ts
try {
  transaction(() => {
    profile.name = result.name;
    throw new Error("validation failed");
  });
} catch (err) {
  // profile.name keeps the value written before the throw
}
```

### Resolve Async Work First

The callback must be synchronous — `transaction()` rejects promise-returning callbacks with a `TypeError` (and the type signature flags them at compile time). Await the async part, then commit its results in one synchronous batch:

```ts
const result = await loadProfile();

transaction(() => {
  profile.name = result.name;
  profile.email = result.email;
});
```

### Writes from Subscribers During Commit

Subscriber callbacks run during the commit flush and may perform their own writes. Those writes are neither swallowed nor folded into the committed batch — they start a fresh transition after the flush, with `previous` updated correctly:

```ts
const a = atom(0);
const seen: Array<[number, number]> = [];

a.subscribe((current, previous) => {
  seen.push([current, previous]);
  if (current === 1) a.set(2); // write from within the commit flush
});

transaction(() => a.set(1));

console.log(seen); // [[0, 0], [1, 0], [2, 1]] — current state, then both transitions
```
