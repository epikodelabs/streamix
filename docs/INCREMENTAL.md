# Incremental Derived Capability (Internal Spike)

Status: **internal experiment, no public API commitment**. This note records the
design for issue #290. The implementation lives in
`projects/libraries/streamix/src/lib/atoms/incremental.ts` and is intentionally
absent from the package export surface.

## Capability shape

Whole-value recomputation is the baseline and the correctness reference. A
caller may attach an explicit strategy:

```ts
incrementalDerived(
  self => self.input, // tracked reactive input description
  {
    compute(input) { /* whole-value reference implementation */ },
    update(previous, previousInput, nextInput) {
      // Return the patched value when the change is describable.
      // Return RECOMPUTE to use compute() instead.
    },
  },
);
```

`update` receives the previous published value and both input descriptions. It
owns the decision of whether the change is representable. There is no implicit
incrementalization: an operator becomes incremental only through an explicit
`update` implementation.

## Invalidation inputs

The reactive input is whatever the `read` callback obtains through tracked
reads. The strategy compares the previous and next input descriptors. For
example, a sorted-list workload can detect a single append or prepend by
length/prefix checks; an aggregate can compare structural identity of a shared
backing collection and a delta field. Anything else returns `RECOMPUTE`.

## Failure behavior

* First evaluation always calls `compute`.
* `RECOMPUTE`, a missing `update`, or an input the strategy declines all call
  `compute`.
* If `compute` throws, the derived records the error through the normal
  `derived()` path. A later recovery re-enters the baseline.
* The derived participates in the ordinary dependency graph, demand tracking,
  transactions, and subscriber delivery; the hook changes only how the value is
  produced.

## Prototype evidence

* Equivalence: `incremental-derived.spec.ts` runs randomized append, prepend,
  removal, and arbitrary-replacement sequences and compares the incremental
  value with a whole-value `derived()` reference after every write.
* Benchmark: `scripts/bench-incremental-derived.mjs` measures an aggregate over
  a 50,000-item shared backing list. On the reference machine, 5,000 appends
  took ~179 ms with whole-value recomputation and ~13 ms with the explicit
  delta update (about 13.5x). The benchmark also verifies the incremental value
  against the baseline at startup.
* Disabled cost: without an `update` implementation the helper is a thin
  wrapper around `derived()`; `incremental-derived.spec.ts` pins that the
  whole-value path runs on every change.

## Open questions

* Whether a future public API should accept typed change descriptions instead
  of the `RECOMPUTE` sentinel.
* Whether the runtime should expose dependency deltas so strategies do not need
  to encode them in the input shape.
* How to compose incremental values through `map`-like operators without
  introducing differential values throughout the runtime.

## Scope guard

This spike does not add differential values, a DBSP engine, or a public API.
It does not incrementalize any existing operator automatically.
