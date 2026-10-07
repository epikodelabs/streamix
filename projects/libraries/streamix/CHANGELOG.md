# Changelog

## Unreleased

- **Scopes keep the atoms they own live.** Creating a scope subscribes to the
  atoms it owns, so a `flow`-backed member starts producing immediately
  instead of waiting for the application to wire a subscription — `app.events`
  reads the current value and derived members track it. `dispose()` releases
  those subscriptions with the rest of the scope's cleanups. Read-only and
  writable atoms are unaffected beyond the empty observer that keeps them hot.
- **SSR and hydration are covered by a harness.** `npm run test:node` renders a
  fixture through `renderApplication` (with `provideServerRendering()`, which
  is what serializes the `ng-state` script) and asserts the server contract:
  lowered blocks keep their marker element empty, every direct binding renders
  through its Angular fallback, and no event listener is attached. A browser
  spec then boots the client over that exact document and asserts both halves:
  Angular's DOM reuse keeps the server's nodes, and the compiled view takes the
  markers over — content rendered, listeners firing exactly once, atom updates
  flowing with no change detection. The server HTML is committed as a fixture,
  regenerated with `STREAMIX_UPDATE_FIXTURES=1`.
- **View mounting is idempotent, and markers only come back for a rebind.** A
  platform that does not set `ngServerMode` (a plain server TestBed, for
  example) could run both the server hook and the first client render, which
  rendered every compiled block twice. Final teardown no longer restores block
  markers either: only a rebind needs them, and mutating a dying view's DOM
  upset Angular's own destroy pass.
- **The component install is a TypeScript transform.** Installing the compiled
  view no longer scans component text: the file is parsed and edited through
  the AST, so generics, `abstract`, and `export default` classes install
  correctly, an authored `ngAfterViewInit` is merged rather than duplicated,
  and idempotence is decided by what the class declares — a comment that
  merely mentions `ɵinstallSxCompiledView(` can no longer disable
  installation. `typescript` is now declared as an optional peer of the
  package; the builder already required it.
- **Zone.js applications get told when scheduling is wrong.** When a global
  `Zone` exists and `provideSxZoneScheduling()` was never installed, the
  renderer scheduler warns once that every Streamix update is dragging an
  Angular change-detection pass along. Nothing is patched implicitly.
- **Sanitizer boundaries are pinned by tests.** URL/resource/HTML sinks
  (`[href]`, `[src]`, `[innerHTML]`, `[srcdoc]`, `[attr.href]`, URL-bearing
  styles) are covered by specs asserting the compiler refuses the reactive
  read and leaves the explicit `.value` form to Angular's sanitizer, while the
  allow-listed attribute/property/style bindings still lower.
- **Two-way bindings compile for writable atoms.**
  `[(value)]="count"` (and `checked`, `selectedIndex`, `valueAsNumber`) on a
  native element lowers to a property binding plus a listener that stores the
  DOM value back through the atom, so the round trip needs no change
  detection. Scope members go through `scope.set`. Security-sensitive
  properties (`[(innerHTML)]`, `attr.*`, `style.*`), derived members, and
  component elements are refused with an actionable error, and a two-way
  binding over plain Angular state is left untouched.
- **Event bindings compile.** Native `(event)="handler(...)"` bindings are
  installed by the compiler and removed from Angular's template, so one click
  runs one handler. Modifiers are reproduced: `.stop`, `.prevent`, `.self`,
  `.once`, `.capture` and key filters such as `(keyup.enter)`. Inside a
  compiled body a handler may read the loop context, so
  `@for (row of rows) { <button (click)="select(row.id)"> }` selects the row
  that was clicked. Component outputs, animations, `window:`/`document:`
  targets, unknown events or modifiers, and non-call handlers stay
  Angular-owned untouched.
- **Control flow nests.** `@if`/`@switch`/`@for` (with `@empty`) inside a
  compiled body now compile instead of forcing the whole outer block back onto
  Angular, so `@for (row of rows) { @if (row.done) { … } }` renders as direct
  DOM. A nested condition or collection may read the enclosing loop context
  (`row.done`) or reactive sources; the enclosing update re-evaluates it
  synchronously. `@let` inside a compiled body is inlined into the expressions
  that read it, including reactive reads.
- **Compound expressions now compile.** `@if (count > 3)`, `@else if`, `@switch`
  over expressions, `@for (row of items.concat(more))`, body interpolations like
  `{{ total * 2 }}`, and native bindings such as `[class.active]="count > 3"`
  are all lowered to direct DOM when every read is a reactive source — including
  scope accessor reads (`model.get('total').value`). The block runtime accepts a
  `{ sources, read }` expression that re-evaluates once per renderer flush, so
  multi-source conditions and collections update with no change detection.
- **Angular templates now fail the build instead of going stale.** A template
  expression that reads a reactive source but mixes it with component state or
  Angular-only expression features (pipes, assignments, template literals) used
  to be left to Angular, which rendered it once and never updated it. Such
  expressions are now rejected with a message naming the read and the fix.
  Composite `@defer` triggers and bodies and root `@let` declarations are
  scanned for the same reason, and scope-backed reads such as
  `{{ model.count * 2 }}` are now recognized as reactive instead of silently
  falling through.
- **Removed** unreachable Angular compiler exports: the legacy structural-plan
  emitter (`emitStructuralBlock`, `emitStructuralModule`, `SxStructuralPlan`,
  `parseSxExpression`, `createSxStructuralPlanEntry`), `emitRuntimeImportHeader`,
  and `isComponentPathExpression`. The `*sx` microsyntax they served is a
  compile error and has been replaced by standard Angular control flow.
- **Removed** the inert `ɵinstallSxAngularZone` no-op and the unused
  `static-block.ts` runtime module. Zone scheduling stays provider-driven
  through `provideSxZoneScheduling()`.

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