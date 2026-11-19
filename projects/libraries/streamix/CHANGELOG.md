# Changelog

## Unreleased

- **Vue compiler:** `v-for` aliases (including destructured patterns) and slot props now create template-local scopes, so reactive reads, scope members, same-name bindings, `v-model`, and assignment lowering never rewrite a shadowed name; the old "v-for alias shadows a Streamix binding" rejection is gone. React's JSX and derived lowering already resolve lexical shadowing; Angular's structural block compiler now lets authored loop aliases shadow same-named component sources (#104, #214).

- **Vue compiler:** derived shorthand now rewrites only plain value reads. `source.safeValue`, `source.error`, `source.subscribe(...)`, `source.set(...)`, `source[key]`, and `source['value']` stay on the atom object instead of becoming `source.value…`; value methods such as `items.map(...)` and literal indexes still read the value. React's derived/JSX lowering and Angular's source-transparent normalization received the same correction (#215).

- **Vue compiler:** lowering `v-model` on a scope member now reports an authored `:value` or mapped `@input`/`@change` on the same element instead of emitting duplicate attributes that Vue's parser rejects (#216).

- **Vue compiler:** `derived(async () => ...)`, async function expressions, and async generators are rejected at build time with a positioned diagnostic across the compiler, Vite, and builder paths; synchronous and generator formulas stay supported (#120). React's compiler reports the same async callbacks at build time. Angular has no compiler pass over `derived`, so its existing runtime guard remains the only check there.

- **Angular:** keyed structural reorders no longer re-walk every moved subtree to reapply `_ngcontent-*` attributes; content scope is applied once when an instance is created. Added a deep-subtree reorder benchmark plus identity, DOM-order and scope regression coverage (#108). React and Vue use their framework reconcilers instead of this runtime.

- **Builders:** Vue, React and Angular watch regeneration now skips writes when the generated text and map are unchanged, and all three restore a backup-only tree left by a crash between swap renames. Each watch batch already shares one semantic program (#123).

- **Correlate:** unmatched early responses are bounded by `earlyLimit` (default 1024) with `drop-oldest` or an `error` overflow policy. `timeout` and `earlyLimit` are validated when the operator is created, before the response iterator is acquired (#125).

- **Handoff:** completion and cancellation no longer wait for user promises. A replacement still being prepared when the source ends is aborted, its eventual resource is disposed without being emitted, and the output completes immediately; neither a stale nor a latest never-settling preparation can hold it open. `dispose` stays fire-and-forget (#126).

- **Gate:** one coordinator observes both pulls so same-tick source values and control changes are admitted in resolution order; documented and tested in both orders for `drop` and `latest` policies (#127).

- **Vue DevTools:** the panel is gated on the shared development flag, renders a listener-free placeholder during SSR, and no longer serializes write previews in production; `useStreamixDevtoolsEvents()` now requires an effect scope and `createStreamixDevtoolsEventsBridge()` provides manual ownership (#223). React's panel is gated the same way, and Angular's panel now subscribes only after its production/server gate.

- **Vue bridges:** a direct `useWritable` write notifies synchronous watchers once instead of twice, and rejected unsubscription/iterator-return teardowns are reported rather than becoming unhandled rejections (#224). React and Angular do not expose a Vue `customRef` or promise-returning teardown, so the equivalent defect does not exist there.

- **Vue compiler:** template scanning now covers `v-memo`, custom directive values, and Vue 3.4 same-name `:foo` / `v-bind:foo` bindings (#225). React and Angular template syntax has no directive equivalent.

- **Vue compiler:** generated composable names are reserved against authored bindings, and type-only imports no longer suppress the real bridge import. React import emission received the same type-only correction, additionally renames generated binding names past authored identifiers, and diagnoses authored bindings that shadow runtime helpers; Angular likewise ignores type-only runtime imports (#226).

- **Vue builder:** `introspection` and `watch` are declared in the application schema, and the hosted Vite builder strips a repeated `sxVue()` from the delegate config with a warning. React's application schema now declares its read `introspection` option as well (#227).

- **Vue compiler:** v-model native input/select checks parse static attributes instead of substring regexes, and parse/unknown-member diagnostics carry real source spans (#228).

- **Vue:** generated bridges, devtools subscriptions, and `useScope` instances now register with Vue's SSR render context, so `renderToString` and streaming renders release subscriptions, async iterators, and owned Streamix scopes instead of leaking one set per request (#212). React SSR never subscribes during rendering and Angular destroys the platform after rendering, so neither adapter had the equivalent leak.

- **Vue compiler:** scope members are classified before a bridge is chosen: nested scope values resolve through `get('…').get('…')`, `method(...)` members stay ordinary calls and are never invoked as source factories, and members the compiler cannot classify are rejected with guidance (#213). React and Angular received equivalent nested-member and method classification for parity.

- **Angular:** component-owned `scope(...)` instances are now disposed when the component is destroyed, including SSR platform teardown. Detection covers field initializers, constructor and lifecycle-hook assignments, and scopes passed through locals; scopes created later in methods are also released. Components with computed template metadata still install cleanup, and module-level or static scopes stay untouched. SSR regression coverage proves both the binding subscription and owned scopes release before `renderApplication` resolves (#212).

- **React:** disposing a pending resource now flips it to a terminal error and settles the promise Suspense is waiting on, so a mounted boundary retries instead of hanging; settled resources keep their data (#208).

- **SSR:** React and Vue snapshots encode `undefined` explicitly (payload version 2; version 1 stays readable) and reject values JSON would silently change — non-finite numbers, `Date`, `Map`, `Set`, bigint, symbols, functions, cycles, and nested `undefined` — before emitting a payload (#149).

- **React compiler:** reactive atom spreads are lowered to their values on intrinsic and component elements, atom values in a native `ref` slot are rejected with guidance, and component ref transport plus valid refs/callbacks are preserved (#166).

- **Builders:** React and Vue builders collect every failing file into one diagnostic, keep React warnings alongside contract errors, and no longer report a bogus read-only error for mixed destructuring (#79).

- **Inspector:** coalesced trace rows now replace their repeat count instead of appending every intermediate count, and emission-bearing, valued, lifecycle, or previously valued rows no longer merge (#154).

- **Inspector:** previews keep arrays recognizable, distinguish `Date`/`Map`/`Set`/`NaN`/`Infinity`/`bigint`/`Symbol`/`undefined`, and mark omitted entries, summarized depth and length caps instead of silently dropping them (#155).

- **Inspector:** the 1000-event history is a ring buffer instead of a push/shift array and still yields frozen chronological snapshots; a Node 22 probe at capacity measured 14 ms vs 110 ms per 500k events. The panel keeps its row shift because DOM removal dominates (#156).

- **Diagnostics:** late activation is documented and covered: nodes created while capture was off stay unobservable after re-enable (no state backfill), disposal releases flow and execution records, and disabling capture freezes rather than clears history (#119).

- **React Vite:** watch invalidation now drops only the cached programs that contain the edited source or use the edited config, instead of clearing every project on each edit; created source modules and JSON/config edits still reset the cache because they can change module resolution (#106). Vue Vite keeps no program cache and is unaffected.

- **Builders/Vite:** React and Vue builders and Vite plugins now share one tsconfig parser, solution-style fallback, and overlay compiler host (`@epikodelabs/streamix/compiler`), leaving config discovery, diagnostics, and watch/cache invalidation host-specific (#122).

- **React tracing:** attribute committed renders to each component's own subscribed sources instead of a shared write counter, so batched commits cannot hand one component's write to another; equal-reference emissions on explicit dedupe-off subscriptions now produce a render trace, and `read()`/`write()` emit the same `explicit atom read`/`explicit atom write` events as Vue without claiming a render. Angular's per-flush render event remains an intentional framework difference (#207).

- **React compiler:** lower logical atom assignments (`&&=`, `||=`, `??=`) to conditional expressions instead of generated synchronous arrows, so `await` and `yield` operands stay in their async/generator context; runtime coverage verifies laziness, results and atom identity (#233). Vue and Angular never synthesize an assignment wrapper, so they are unaffected.

- **Builders:** React and Angular install the virtual `tsconfig.app.json` atomically as part of the generation transaction; a failure after the output swap now restores the last committed virtual tree byte for byte instead of serving the failed generation (#231). Vue has no post-swap filesystem write, so the equivalent defect does not exist there.

- **React:** release abandoned render-owned instances and keep resource snapshot reads pure; verified Vue/Angular cleanup parity (#211).

- **Builders:** React watch diagnostics report the same authored workspace-relative path as full regeneration; added React and Vue path-parity coverage, with Angular's consistent source-relative behavior verified (#209).

- **React Vite:** JSX detection parses `.tsx`/`.jsx` candidates instead of regex-guessing comparisons and type assertions, so ordinary modules no longer build a semantic program (#210).

- **React compiler:** reject nested reactive aliases and destructures; verified Vue/Angular explicit-read boundaries (#203).

- **Builders:** share semantic programs across watch refreshes in React, Vue and Angular (#205).

- **Compiler parity:** resolve hoisted `var` and class shadows in React/Vue without hiding genuine atom reads; verified Angular symbol resolution (#165).
- **React compiler:** reject implicit class-component atom writes and preserve explicit source methods; verified Vue/Angular handler-write parity (#200).
- **React compiler:** adopt cast-wrapped reactive initializers and preserve switch-local shadowing (#105).
- **Vue compiler:** preserve loop/catch/switch shadows, pass bridge names correctly, and adopt let/var and cast-wrapped declarations (#86, #87, #105).
- **Angular builder:** recognize cast-wrapped factories and scope fields, with shared runtime parity checks for all three frameworks.
- **React:** fixed Activity recovery, subscription deduplication and snapshot hydration.
- **React compiler:** preserved local objects that shadow atom-map names (#199).
- **React compiler:** preserved assignment results and single RHS evaluation, including concise callbacks (#164).
- **React compiler:** report bare atom reads in `useMemo`, `useEffect` and `useCallback` with guidance for explicit reads (#204).
- **Views:** pending atoms and flows render empty across React, Vue and Angular instead of exposing the internal sentinel (#84).
- **Angular compiler:** native `.value` bindings require reactive proof; ordinary objects and form controls stay Angular-owned (#171).
- **Introspection:** fixed builds for projects without Streamix sources.
- **Push sources:** added `fromPush()`'s `prefetch: false` option and a FIFO demo.
- **Sharing:** fixed `share()` reconnection and `shareReplay()` cache retention after completion (#92, #93).
- **Replay:** `shareReplay()` rejects invalid buffer sizes to prevent corrupted history (#68).
- **Tooling:** updated browser targets and fixed duplicate test modules on Windows.
- **Builders:** React and Angular regeneration is transactional like Vue's — every pass compiles into a staging sibling and swaps atomically, so a failed generation (compiler error or fs failure) leaves the previous virtual tree serving untouched (#78). React's watch-path writes are atomic like Vue's, all builders sweep staging/backup siblings abandoned by crashed generations and restore the last good tree from the backup, and every generator validates `sourceRoot` before touching disk.
- **Builders:** full framework parity across the three builders. Vue now writes the compiler's authored-position source map beside each SFC and its Vite delegate chains it (Angular writes esbuild-chained token maps like React's); Angular regenerates a single authored file on watch edits instead of re-running the whole pass; all three share one watcher shape (per-directory fallback, 50 ms coalescing debounce, batched relative paths), one `sourceRoot` validation rule set, one entry-name convention (`main`/`index`, `.ts/.tsx/.js/.jsx`, root or `src/`), the same log severities, and the same `.sx.ts` sidecar stripping. React's generator functions are now exported (`generateReactProject`, `regenerateReactFile`, `virtualRootOf`) matching Vue's surface.

## 3.0.12 - 2026-11-14

- **Fix:** `switchMap()` falls back to asynchronous pulls for iterators that expose `__tryNext` without push notifications. Pipelines after `takeUntil`, `skipUntil`, `delayUntil` and `bufferUntil` now deliver values, completion and errors instead of hanging.
- **Fix:** `expand()` streams children incrementally, so a non-terminating child no longer blocks the parent or buffers all child values. Depth/breadth traversal and `maxDepth` are preserved; cancellation and errors close suspended child iterators and the source.
- **Breaking:** `timer(due)` is now one-shot. It emits `0` once after `due` milliseconds and completes, matching RxJS; it no longer repeats every `due` milliseconds, so explicit `take(1)` is unnecessary. `timer(due, period)` keeps its contract (first emission after `due`, then every `period`). `interval(period)` now waits one full period before its first tick, matching RxJS and `setInterval`; it is now `timer(period, period)`.

## 3.0.11 - 2026-11-09

- **Lenses and pull-shaped unfolds.** `lens(source, path)` creates a focused atom over a property or nested path: reads stay dependency-tracked, unrelated source updates do not emit, and writes copy only the containers along the path so untouched branches keep their identity and frozen snapshots are never mutated. A writable source produces a writable lens; a read-only source produces a read-only one, and disposing a lens never disposes its source. `unfold(initialState, step)` produces a genuinely pull-driven async iterable: each `iterator.next()` evaluates at most one step, the transition is deferred until the following pull, and `return()`/`throw()` abort the signal supplied to the step. Wrap it in `flow()` when an atom is needed.
- **`fromPush()` replaces the shared-source utility.** `fromPush(connect, options)` adapts callback-driven APIs to a shared Atom: `connect` receives a backpressure-aware `PushSink` (`next`, `error`, `complete`) and an `AbortSignal`, with discrete/analog modes, bounded capacity, and block/drop/error overflow policies. `timer()`, `addListener()`, and the DOM factories are built on it, and `createSharedSource` is no longer exported.
- **Breaking:** the `loop()` factory is removed. Use `unfold()` wrapped in `flow()`, or an async generator, instead. The generators guide now points at `unfold`.

## 3.0.10 - 2026-10-25

- **Dependency mitigation.** The published TypeScript peer floor drops from `>=6.0.0` to `>=5.9.3`, and the workspace toolchain steps down from Angular 22.1 / TypeScript 6.0 to Angular 21.1 / TypeScript 5.9 — including ng-packagr and the Angular CLI, build, and compiler packages. Adopting Streamix no longer pushes consumers onto the newest major toolchain: Angular peers stay at their `>=20.0.0` floor, so hosts on Angular 20 or 21 work unchanged.

## 3.0.9 - 2026-10-25

- **Angular interpolation fixes.** Multi-part interpolations now update in zoneless apps, including combinations of standalone atoms, scoped atoms, literal text, and plain component values. Plain values are sampled initially and when an atom used by the binding emits.
- Safe interpolated attributes and text around sibling elements now update directly while preserving DOM identity. Compiled loop expressions support mixed local, reactive, and sampled component reads, including standalone atoms named `count`.
- Added focused compiler and browser regression tests for interpolation, dependency deduplication, nullish values, sampling, and teardown, and documented the update behavior.

## 3.0.8 - 2026-10-25

- **Introspection moves behind its own entry.** The inspector, runtime diagnostics accounting, and operator execution tracking moved to `@epikodelabs/streamix/introspection`; the default core keeps only inert no-op seams, so applications that never enable introspection download and execute none of it (the root build dropped from ~134 KB to ~102 KB minified). The compiler injects the entry import into instrumented dev builds automatically, and `enableStreamixIntrospection` / `mountStreamixInspector` now come from the entry instead of the package root. In the inspector, scopes report as `live · N members` from the moment they exist instead of falling back to unevaluated.
- **Compiled-template hardening.** Nested `@for` loops and richer bindings now compile cleanly: loop locals are proven before nested block expressions are embedded, local reads extract through component setup, lowered-value casts are restricted to compiler-owned literals, script-context-breaking characters in embedded literals are escaped, and the safe style allowlist covers common visual properties.
- **Framework lifecycle fixes.** A completed Vue flow now serves its last value through the bridge instead of disposing its backing atom, so one finished flow can no longer freeze the rest of the component's template updates. React-owned callable scopes keep their scope classification in the introspection trace, and the Vue builder gained a Vite build and dev-server target that reuses each app's authored `vite.config.ts`.
- Derived callbacks and the live metrics chart were modernized, and the published package metadata, public entry points, and README were aligned for the shipped 3.0.8 artifact.

## 3.0.7 - 2026-10-20

- **Meet the inspector.😊** An in-app diagnostics overlay, mounted automatically in dev builds and shared by Angular, React, and Vue: live tabs for Scopes (member state), Atoms, Flows, and a Trace that names every write with its value and timing.
- Fixed expand cancellation: it now closes the active child iterator, clears queued values, and ignores async results that arrive after cancellation. Errors also clean up the active child.
- NO_INITIAL_VALUE is the only way to be empty. Value-less atoms and flows read it; deriveds wait for all inputs instead of seeing undefined; conditional dependencies swap edges cleanly.

## 3.0.6 - 2026-10-12

- **Angular DevTools:** added the exported `StreamixDevtools` in-app panel for
  inspecting the shared reactive trace. Compiled binding tables now record
  subscriptions, writes, and teardowns with stable binding labels.
- **Framework adoption:** expanded React support for class, HOC, and anonymous
  default components, and added ownership-aware Vue scope bridging plus its
  editor and build tooling.
- Hardened Angular, React, and Vue compiler and runtime bindings across SSR,
  lifecycle, and reactive update paths.


## 3.0.5 - 2026-10-11

- Hardening **Angular / React / Vue** subpackages: framework bindings that subscribe atoms and update the UI without manual wiring (Angular directives avoiding detectChanges(), React's useStreamixSource on useSyncExternalStore, Vue's customRef-based useWritable).
- **Documentation:** refreshed adoption, SSR/hydration, editor, and builder
  guides for all three frameworks.


## 3.0.4 - 2026-10-07

- **Automatic subscription for scoped atoms, documented end to end.😊** A scope
  keeps its atoms awake: a `flow`-backed member produces as soon as the scope
  exists, derived members track it, and `dispose()` stops it (rule #12). The
  runtime already behaved this way — this release pins it with specs and states
  it in the docs, next to the fourteen rules from
  [Chronicles #19](https://github.com/epikodelabs/streamix/discussions/36).
- **Angular adoption layer:** templates compile compound expressions, nested
  `@if`/`@for`/`@switch` bodies, and `@let`; native events (with
  `.stop`/`.prevent`/`.once`/key modifiers) and two-way bindings for writable
  atoms lower to direct DOM; the component install is a TypeScript AST
  transform; in-zone scheduling warns once; SSR and hydration are covered by a
  Node suite and a browser spec that hydrates the committed server document.
- **Breaking:** the compiler rejects a reactive read it cannot own instead of
  leaving it to Angular to go stale, and the unreachable `*sx`-era exports
  (`emitStructuralBlock`, `emitStructuralModule`, `SxStructuralPlan`,
  `parseSxExpression`, `createSxStructuralPlanEntry`, `emitRuntimeImportHeader`,
  `isComponentPathExpression`, `ɵinstallSxAngularZone`) are removed.

## 3.0.3 - 2026-09-28

- Atom subscription replay: Subscribing to an initialized Atom now immediately replays its current value.
Initialized and derived Atoms replay synchronously.
atom(undefined) correctly replays undefined.
Uninitialized Atoms remain silent until their first value.
Atoms produced from Flows preserve replay semantics without emitting duplicate initial values.

- Flow replay behavior: Flow-backed Atoms now expose the current value consistently with normal Atoms. For example, flow(atom(7)) produces the current 7 followed by subsequent updates without duplicating the replayed value.

## 3.0.2 - 2026-09-25

- Added Angular, React, and Vue adoption layers for Streamix, including direct reactive bindings and framework-native lifecycle integration.
- Expanded the Angular compiler/runtime with direct DOM bindings, compiled structural `sx` blocks, keyed rendering, lifecycle/build integration, coalesced scheduling, and renderer correctness/benchmark coverage.

## 3.0.1

The v3 rewrite. The subject-centric streaming API gives way to a three-part model — **atoms** for values, **flows** for sequences, **scopes** for ownership — with the async-iterator foundation carried over from 2.x.

- **Atoms**: `atom()`, `derived()`, and `flow()` as the reactive primitives, with synchronous reads, subscriptions, and async iteration.
- **Scopes**: `scope()` groups state behind plain properties with computed fields, `method()` actions, disposal boundaries, and snapshot support.
- **Transactions**: `transaction()` batches several writes into one reactive update.
- **Piping is a function**: `pipe(source, ...operators)` replaces the v2 `.pipe()` method chaining. Sources can be atoms, flows, or any async iterable; results are atoms.
- **Removed**: the `Stream`/`Subject`/`ReplaySubject`/`BehaviorSubject` surface and its factory functions.
- **Externalized**: coroutines, router, and forms moved to sibling packages — `@epikodelabs/coroutines`, `@epikodelabs/waypoint`, and `@epikodelabs/forms` — all compatible with v3.
- **Retained entry points**: `aggregates`, `dom`, and `networking` continue to ship from the core package.
- A [v2 → v3 migration guide](https://epikodelabs.github.io/streamix/MIGRATION) covers the mapping.

## 2.0.53

Fixed lifecycle, cancellation, timing, and error handling across take, delay, finalize, from, withLatestFrom, and merge.

## 2.0.52

Fixed `filter(...)` TypeScript inference by adding overloads so predicate callbacks are no longer misread as literal function values, and updated the React infinite-scroll example to use an explicit event parameter.

## 2.0.51

Fixed package publishing by removing the generated `dist/streamix/.npmignore` file that excluded secondary entry point `package.json` files from the npm tarball.

## 2.0.50

Fixed iterator lifecycle, async coordination, and transport behavior across the v2 line.

## 2.0.49

Normalized all catch/rejection errors to Error instances

- Apply err instanceof Error ? err : new Error(String(err)) across
  abstractions, operators, streams, subjects, utils, converters, and primitives.
- Add normalizeError helper in utils/helpers.ts and use it where imports allow.
- Remove a dead, unexported stream adapter with a broken import.

## 2.0.48

- **Feature Complete**: This release marks the final feature-complete version of the 2.x series. The API is now considered stable and will enter a long-term support (LTS) phase, receiving only critical bug fixes. Future feature development and breaking changes will be targeted for the 3.x series.

## 2.0.46

- Reworked coroutines into a first-class concurrency layer for streamix: `compute()` now makes worker-pool offloading practical for real workloads, `compose()` lets whole background pipelines run as one unit, and `actor()` adds long-lived stateful workers with structured messaging.
- Centralized default upstream teardown propagation in `createOperator(...)`, so simple operators across the core and companion packages no longer need redundant passthrough `return()` / `throw()` methods.
- Restored library typecheck path resolution by keeping the package-level TypeScript path aliases active during `tsconfig.lib.json` builds.

## 2.0.45

Added the `actor` coroutine API and shipped follow-up fixes across coroutine primitives, worker lifecycle handling, networking streams, and documentation. Updated stream retry semantics, added transactional `commit(...)`, removed the hidden raw-iterator hook, and bumped the test runner dependency.

## 2.0.44

Removed the internal `DROPPED` backpressure mechanism and simplified operator, stream, and subject internals across the library.

- **`operator.ts`** — Removed `DROPPED`, `isDroppedResult`, `DroppedResult`, and `nextSourceResult`. Operators now handle suppression internally with simple loops instead of emitting special dropped signals.
- **`stream.ts`** — Eliminated all dropped-result filtering from the stream pipeline and public iterator wrapper.
- **`subject.ts`** — Removed the `drop()` method and dropped-result filtering from async-iterator listeners.
- **`iterator.ts`** — Removed `__pushDropped`, `pushDropped`, and the `dropped` flag from iterator results and pending-push replay.
- **Aggregate operators** — Simplified `average`, `count`, `every`, `max`, `min`, `mode`, `none`, `some`, `sum`, and `unique` implementations.
- **Coroutine operators** — Cleaned up `compose` and `coroutine` internals.
- **General cleanup** — Removed unused imports and dead code across streams, operators, converters, and utilities.

## 2.0.43

Fixed stream lifecycle and networking edge cases across the core and companion packages.

- **`stream.ts`** — Track subscribers per active generator run so restarted multicast streams abort correctly when the last subscriber of the new run unsubscribes.
- **`httpClient.ts`** — Let `useOauth()` retry `401 Unauthorized` responses even when the transport throws before returning a context, and resolve relative request URLs with query params against the current runtime origin instead of forcing `http://localhost`.
- **`webSocket.ts`** — Close sockets during the `CONNECTING` phase as well as `OPEN`, and discard queued outbound messages once the stream has been closed.

## 2.0.42

Fixed iterator-lifecycle regressions in `fromAny`, `share`, `subject`, and `semaphore`.

- **`fromAny.ts`** — Treat `null` and `undefined` as scalar values instead of probing iterator symbols on them, fixing `fromAny(undefined)`, `fromAny(null)`, promise-of-void inputs, and promise-backed notifier flows such as `delayUntil(Promise<void>)`.
- **`share.ts`** — Restored per-consumer iterator cancellation semantics so `iterator.throw()` only closes the calling consumer instead of erroring the shared multicast source for every subscriber.
- **`semaphore.ts`** — Restored microtask-based waiter resumption so FIFO acquire order remains deterministic without running the next waiter inline inside the releasing call stack.
- **`subject.ts`** — Async-iterator listeners are now detached on `throw()` as well as `return()`, preventing abandoned listeners after consumer-level cancellation.

## 2.0.40

Performance optimizations and resource cleanup improvements:

- **`stream.ts`** — Eliminated per-emission array allocation in `pipeSourceThrough` by hoisting the receivers array instead of recreating it on every `getReceivers()` call.
- **`coordinator.ts`** — Optimized `allDone()` from O(n) to O(1) by tracking an `activeCount` counter, and simplified `getActiveSourceCount()` to a constant-time return.
- **`replaySubject.ts`** — Replaced O(n) `Array.prototype.shift()` with a circular buffer for bounded replay capacity, making all buffer operations O(1).
- **`map`, `filter`, `scan`, `groupBy`** — Added `return()` and `throw()` propagation to source iterators, preventing resource leaks when downstream consumers cancel iteration early.
- **`switchMap.ts`** — Fixed potential unhandled promise rejection when cancelling previous inner streams; now catches async `return()` rejections properly.
- **`combineLatest.ts`** — Removed unnecessary `[...latestValues]` spread on every emission, yielding the mutable array directly and saving an allocation per event.
- **`mergeMap.ts`** — Added optional `bufferSize` parameter (default: `Infinity`) to cap the source-value queue when the concurrency limit is reached, preventing unbounded memory growth with fast producers.
- **`httpClient.ts`** — Fixed O(n²) `Uint8Array` growth in `readFull` by accumulating chunks and copying each exactly once into a final buffer.

## 2.0.39

Enforced the `DROPPED` backpressure contract across the entire operator and stream pipeline.

## 2.0.38

This is the first official release of Streamix. The 2.x line now serves as the stable public baseline for pull-based reactive streams built on async iterators, with strong type inference across operators and subjects plus the companion coroutines, DOM, and networking packages.

## 2.0.37

Added support for `dropped` iterator results: public iteration skips them, while operator chains continue to propagate them internally.

## 2.0.35

Refactored `Stream`, `Subject`, `ReplaySubject`, and `BehaviorSubject` to use dual generic parameters for input and output types, enabling robust type inference through operator chains and subscriptions. Updated all `subscribe` and `query` method signatures to reflect the correct output type, ensuring type safety and better developer experience. All stream and subject factory functions and instance methods now preserve and expose accurate types throughout pipelines.

## 2.0.32

Removed tracing package/module and related runtime/tracer code. Cleaned core stream internals from metadata, timestamps, counters, ids, temporary shims, and legacy hook-based compatibility paths. Reworked operator internals to coordinator-based flow.

## 2.0.31

Refactored tracing module architecture for better separation of concerns: split into `core` (abstractions), `runtime` (hooks integration), and `tracer` (implementation). Added `unregisterRuntimeHooks()` for cleanup, new `emitted` event for value emission tracking, and improved trace correlation in sampling/debouncing operators (`audit`, `debounce`, `sample`, `throttle`, `delayWhile`, `delayUntil`, `share`, `shareReplay`). Fixed subscription cleanup in React docs examples. Updated README with monorepo structure documentation.

## 2.0.30

Subjects were tightened again around async-iterator backpressure, the `takeUntil`/`skipUntil`/`delayUntil` operators now mirror the iterator-first lifecycle so cancellation and cleanup behave predictably. The scheduler was removed in favor of direct task coordination.

## 2.0.29

Rewrote subjects internals to guard async-iterator backpressure and avoid races; all subjects are sync; deferred iterator processing to avoid notifier/source races. Fixed several unsubscribe and race issues in subject/operator chains that caused flaky tests.

## 2.0.28

Buffer and subject internals were reworked: synchronization removed in favor of scheduler-queued methods, `ReplaySubject` now uses the scheduler, and `shareReplay` aligns with strict backpressure and async delivery. Lock and semaphore are deprecated. Added edge-case tests for subjects and buffers, with various type/config/docs corrections and cleanup.

## 2.0.26

Global scheduler for improved task coordination across streams and operators. Fixed several edge cases in stream operators (`takeUntil`, `skipUntil`) to ensure proper subscription handling and completion propagation. Improved `Semaphore` implementation and tests for deterministic FIFO unblocking of waiting acquires.

## 2.0.23

BREAKING: Fixed AsyncIterator protocol compliance across all stream operators: All operators now follow the standard pattern: while (true) → check completion → process → return

## 2.0.22

Retained .map files to improve developer experience.

## 2.0.21

Small fixes, added `forAny` converter, eachValueFrom correctly propagates void values. Updated documentation

## 2.0.20

Introduced detailed documentation for `Coroutines`, explaining how to offload heavy tasks to background threads while keeping apps responsive. Helper functions for asynchronous operations are now included directly in the main package

## 2.0.18

Default Parser Support: `request<T>` now uses `readStatus` as a default parser if none is provided. Reordered parameters in all HTTP methods (`get`, `post`, `put`, `patch`, `delete`): `parser` now comes **after** optional `options`
 
## 2.0.17

You now have a robust, type-safe, and ergonomic reactive streaming library built on modern TypeScript patterns. (Well done!)

## 2.0.16

Comprehensive JSDoc comments were added to all public functions. The codebase now features stronger TypeScript types, leading to better code completion and compile-time error checking.

## 2.0.15

All streams are now **multicast** by default, enabling shared execution and improved performance across multiple subscribers

## 2.0.14

We have added AbortController support to most stream creators to enable proper cancellation and resource cleanup when subscribers unsubscribe. This allows streams to stop producing values promptly, avoid memory leaks, and clean up internal iterators or event listeners automatically.

## 2.0.12

Refactored core operators to use pure AsyncIterator logic without relying on Subject, resulting in cleaner and more predictable behavior. Added the `observeOn` operator for microtask/macrotask scheduling. Renamed the `value` property of Subject to `value` to better reflect its intention and humorous design.

## 2.0.11

All built-in operators now fully support asynchronous callbacks. You can provide async functions to operators such as `map`, `filter`, `reduce`, and custom operators without manual workarounds or hacks. Receivers can now be asynchronous. Streamix handles awaiting async callbacks internally, ensuring proper flow control and error propagation.

## 2.0.10

Both `createSubject()` and `createBehaviorSubject()` now expose a synchronously accessible `.value` property that immediately reflects the latest value passed to `.next()`, even before it has propagated to all subscribers.

## 2.0.8

Improved tracking of pending readers to prevent negative counts and ensure buffer slots are released exactly once.

## 2.0.7

The buffer implementation was corrected to ensure proper synchronization between writers and readers, especially in scenarios involving concurrent access and stream completion. Previously, the `readSemaphore` was released for all active readers regardless of whether they were actually pending, leading to incorrect wakeups and race conditions.

## 2.0.6

Due to the asynchronous nature of the internal buffer, `getValue()` is now an async method returning `Promise<T | undefined>`. This ensures consistent and race-free access to the latest buffered value across concurrent consumers.

## 2.0.5

Both Subject and BehaviorSubject now use SingleValueBuffer internally. It offers a more direct and efficient backpressure mechanism for single-value streams (like Subjects and BehaviorSubjects). Unlike CyclicBuffer, it doesn't maintain a history of values beyond the latest one, simplifying the internal logic and potentially reducing memory overhead for these specific use cases. The SingleValueBuffer explicitly provides a value getter, which is a significant departure and a key feature compared to the generic CyclicBuffer. 

## 2.0.1

Fully refactored all built-in operators, replacing complex subscription management with a clean, unified async iterator-based design. Operators now implement the async iterable protocol (`next()`, `return()`, `throw()`) directly, eliminating callback spaghetti and ensuring straightforward, predictable, and maintainable flow control. This approach improves resource management, unsubscription handling, and overall operator performance.

## 1.0.20

Operators in a pipeline were applied left to right — the first operator wrapped the source, followed by the next, and so on. Now operators are applied in reverse order, from right to left — the last operator wraps the source first. Streamix now includes many new built-in operators, enabling richer stream manipulation out of the box. `createMapper` method receives both input and output streams.

## 1.0.18

The `Subscription` type has been enhanced with two new methods: `listen` and `value`. The `listen` method allows for efficient tracking of stream updates. The `value` method gives direct access to the last emitted value, making it easier to retrieve the current state of a stream without additional boilerplate.

## 1.0.16

Streamix now features pull-based subjects, allowing subscribers to independently pull values at their own pace rather than receiving pushed emissions. This ensures that late subscribers can access past values without missing emissions, improving backpressure handling and memory efficiency. Subscriptions are now fully independent, preventing one subscriber's lifecycle from affecting others. Additionally, pull-based subjects support async iteration (`for await...of`), making them more flexible for asynchronous workflows while enhancing error propagation and buffer management.

## 1.0.14

Various improvements and changes: updated test apps, renamed `StreamOperator` to `StreamMapper`, reorganized package structure, added debug configurations for jasmine scripts, removed emission abstraction, and corrected package metadata.

## 1.0.12

In version 1.0.12 of Streamix, several refactoring efforts were completed to enhance code organization and functionality. The `onIntersection` subscription was reimplemented as a subject, improving event handling efficiency. Additionally, multiple streams were converted into subjects without relying on semaphores, reducing potential synchronization issues. A fix was applied to ensure proper event dispatching from `fromEvent` streams, aligning them with other subscription types. Furthermore, code cleanup measures were taken, including the removal of unnecessary utility folders and dependencies updates. The changelog generation script was integrated into the release process, ensuring documentation consistency. Various minor bugs were fixed, such as adding a completion check for subject listeners and correcting event handling implementations. All these changes contribute to a more streamlined and efficient codebase with improved maintainability.

## 1.0.11

In version 1.0.11 of Streamix, several important updates were introduced. The library underwent significant refactoring to streamline its architecture and improve efficiency. A new feature was added, the `oauth` middleware, which simplifies token handling by automating the token flow process. Additionally, various fixes and optimizations were implemented across different components, such as cache management and request initialization, ensuring better performance and reliability. The release also includes minor improvements in documentation and test cases to enhance user experience.

## 1.0.10

In version 1.0.10, Streamix introduced several improvements and bug fixes to enhance its functionality and stability. Key changes include adding support for `eventEmitter`, which allows for more flexible data handling, `asyncPipe` with improved efficiency, and ensuring compatibility with the latest JavaScript standards. Additionally, there were updates to the documentation to reflect these changes.

## 1.0.9

In version 1.0.9 of Streamix, several improvements and bug fixes were implemented to enhance performance and stability. Highlights include adding a typing effect for output, refining HTTP parsing logic with `chunkParser`, implementing changes to the changelog and configurations, introducing coroutines for subfolders, and addressing issues related to object URL management and JSON handling.

## 1.0.8

In version 1.0.8, Streamix introduced several improvements and bug fixes. Key features include the addition of a custom fetch middleware for handling JSON responses efficiently, enhanced documentation with jsdoc comments, and optimization in request processing by setting default params. Additionally, middlewares were made asynchronous, improving performance in asynchronous operations. The Travel Blog project was added as a new feature, along with various other minor enhancements and bug fixes, ensuring the library remains lightweight and efficient.

## 1.0.7

This release includes several important updates and bug fixes, such as introducing a new HTTP client with improved security features, enhancing data fetching capabilities, and making significant improvements to error handling and logging.

## 1.0.6

In version 1.0.6, Streamix underwent several minor updates and improvements. The package gained a logo addition to enhance its branding, an updated description to reflect new features or fixes, and a link added for better documentation access.

## 1.0.5+

New features and improvements including `httpFetch` integration, `groupBy` reimplementation, corrections in `package.json`, and enhanced testing capabilities.

## 1.0.4

This release introduces several improvements to Streamix, including async support through updated coroutine handling, a fallback mechanism for synchronous operations, and minor bug fixes and code cleanup.

## 1.0.2

A lightweight Streamix update introducing new operators and enhancing existing ones, with improved performance and bug fixes.

## 0.2.2

Streamix 0.2.2 introduces several improvements and bug fixes, including a new stream implementation, enhanced method reimplementation for better functionality, additional utility methods like `concatMap` and `splitMap`, corrections to various emission-related functions such as `removeFailed` and `failedRemove`, introduction of the 'name' parameter in `createStream`, improved event handling with an event emitter replacing hooks, optimizations for performance, and compatibility adjustments. The release also includes bug fixes across multiple components, ensuring better stability and functionality.

## 0.2.1

In this version, Streamix introduced a new stream implementation and enhanced its emission capabilities with methods like `next` and `T` to emission. The package also includes optimizations like reducing unused parameters and improved event handling through an event emitter system. Additionally, several helper methods were added such as `concatMap` and `createSubscription`, along with corrections across various functionalities to improve stability and performance.

## 0.1.14

This release, 0.1.14, introduces several improvements and bug fixes to Streamix, including enhanced event handling with a new `BusEvent` type, removal of unnecessary functionality like the 'finalize' event emission, and support for conditional reduction methods. Additionally, dependencies were updated, and some redundant code was removed to streamline the library's architecture. The release also includes minor documentation updates and corrections across various components to improve clarity and functionality.

## 0.1.11

Streamix 0.1.11 introduces several improvements and bug fixes, including simplifying key stream operators like `delay` and `concatMap`, enhancing performance through sync operations, adding new streams such as `fromAnimationFrame`, and correcting issues related to emission counters and subscription handling.

## 0.1.8

Streamix 0.1.8 introduces several key improvements and bug fixes, including enhanced stream handling with non-blocking operators like `withLatestFrom()`, better error propagation by passing errors as events rather than emissions, removal of unnecessary awaits for callbacks except finalization, and updates to the version number.

## 0.1.7

Various improvements and bug fixes in Streamix v0.1.7, including updated stream components, added test cases for `mergeMap` and `switchMap`, corrections to code structure, implementation of event bus as a generator, cleanup of unused variables, removal of flags with setters, introduction of `eachValueFrom` method with tests, and updates to the pipeline and operator components.

## 0.1.6

In version 0.1.6 of Streamix, several improvements and bug fixes were implemented across various components including stream and bus operations, compute functions, and receiver integration. Key updates include the introduction of optional methods in receivers, corrections to how streams are merged and computed, enhanced handling of asynchronous operations using awaitables, and the addition of a `clone` method with an initialization step. Additionally, some internal files were reverted due to testing issues, ensuring better compatibility and functionality. The release also includes optimizations for better performance and streamlined API documentation.

## 0.1.5

Streamix 0.1.5 introduces several key improvements and bug fixes, enhancing performance and functionality. The package includes a lighter footprint with reduced dependencies, optimized operators for better handling of async/await tasks, enhanced event handling, and improved integration with JavaScript web workers. Additionally, new features like the `pipe` operator and asynchronous generators are added, along with refactoring of emission logic to improve reliability and user experience.

## 0.0.15

Initial version released.

## 0.0.11

Streamix 0.0.11 introduces several improvements, including enhanced stream efficiency with optimized processing algorithms and a new API for better integration with existing applications. Additionally, performance bottlenecks were addressed through refactoring and code optimization techniques.

## 0.0.10

Re Streamix 0.0.10: Implemented streams reimplementing, corrections applied, and operators now use an init function for initialization on stream emission.

## 0.0.9

In version 0.0.9, Streamix introduced several key improvements: support for chunking with a `delayMs` parameter allowing for more flexible data streaming, an operator init method enhancing functionality, and corrections to the subscription methods ensuring proper behavior. The release also eliminated unnecessary methods like 'clone' and 'shared', improving performance by reducing overhead. Chunk creation was optimized based on the outer stream's operations, preventing unnecessary pipelining which enhances efficiency. Additionally, default values for 'delayMs' provide a starting point for developers.

## 0.0.8

Streamix v0.0.8 introduces several improvements, including the introduction of hooks for subscribers, an async processing callback, and the addition of a parallel method to handle concurrency. The `chunk` class was enhanced with a `source` property in its onEmission parameter. The `emit` signature was corrected, and various internal hook methods were updated, such as adding ownership tracking using weak references. Additionally, the binding function always returns a promise, improving reliability. Performance optimizations include removing redundant stream hooks and implementing cleanup methods for define operators.

## 0.0.7

In version v0.0.7 of Streamix, several improvements and bug fixes were implemented. Key changes include introducing new hooks like `defaultIfEmpty`, enhancing operator functionality with `bufferCount` and `compute` operators, refining the logic for subjects to use `next` methods, removing unnecessary code such as stream clone within a pipeline, and fixing issues related to emit methods and parameter usage. Additionally, there are corrections to operator implementations, including simplifying the subject logic, ensuring proper error handling with `catch` operators, and improving test cases for better reliability. The release also addresses performance considerations by moving stream complete into settimeout and optimizing the use of promises.

## v0.0.6

Streamix v0.0.6 introduces several improvements and bug fixes, including enhanced operator support with new methods like `iif`, extended functionality for `fromEvent` streams, and optimized performance. New features such as the `race` method and improved handling of cancellations have been added. The library now supports proxying emission operations through stream sinks and includes additional utility functions. Bug fixes address issues in parallel execution, error handling, and test coverage, ensuring better reliability and compatibility.
