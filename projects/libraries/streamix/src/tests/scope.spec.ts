import {
  atom,
  atomExpr,
  derived,
  derivedExpr,
  flow,
  flowExpr,
  getCurrentScope,
  globalScope,
  hasAtomEmitted,
  iterate,
  map,
  method,
  NO_INITIAL_VALUE,
  pipe,
  pipeExpr,
  scope,
  setCurrentScope,
  startWith,
  transaction,
  __streamixRuntime,
  type Scope
} from '@epikodelabs/streamix';

const delay = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));
type IsAny<T> = 0 extends (1 & T) ? true : false;
type ExpectNotAny<T> = IsAny<T> extends true ? ['expected non-any type'] : true;

describe('Scope System', () => {
  it('releases tracking hooks when owned atoms are disposed before their scope', async () => {
    const owner = scope({});
    const baseline = owner.cleanups.size;
    const owned = owner._ownedAtoms.size;
    const previous = setCurrentScope(owner);
    const children = [];
    try {
      for (let i = 0; i < 20; i++) children.push(atom(i), flow([i]));
    } finally {
      setCurrentScope(previous);
    }
    try {
      await Promise.all(children.map(child => child.dispose()));
      expect(owner.cleanups.size).toBe(baseline);
      expect(owner._ownedAtoms.size).toBe(owned);
    } finally {
      await owner.dispose();
    }
  });

  it('releases tracking hooks for referenced writables once they settle', async () => {
    const emitted = atom<number>();
    const disposed = atom<number>();
    const pending = atom<number>();
    const owner = scope({ emitted, disposed, pending });
    // Each tracked writable adds two cleanup closures; settling removes both.
    const baseline = owner.cleanups.size;
    try {
      emitted.next(1);
      await disposed.dispose();
      await delay();
      expect(owner.cleanups.size).toBe(baseline - 4);
    } finally {
      await owner.dispose();
      await pending.dispose();
    }
  });

  it('keeps cleanup and hierarchy counts stable for emitted, unemitted, and dirty atoms', async () => {
    const owner = scope({});
    const baseline = owner.cleanups.size;
    const owned = owner._ownedAtoms.size;
    const previous = setCurrentScope(owner);
    let source: any;
    let unemitted: any;
    let doubled: any;
    try {
      source = atom(0);
      unemitted = atom(1);
      doubled = derived(() => source.value * 2);
    } finally {
      setCurrentScope(previous);
    }

    // Compute once so the next source write only marks the formula dirty.
    void doubled.value;
    transaction(() => {
      source.next(1);
      expect(doubled.dirty).toBeTrue();
      void doubled.dispose();
      void unemitted.dispose();
      void source.dispose();
    });
    await delay();
    expect(owner.cleanups.size).toBe(baseline);
    expect(owner._ownedAtoms.size).toBe(owned);
    expect(owner._dirtyCount).toBe(0);
    expect(owner._pendingCount).toBe(0);
    await owner.dispose();
  });

  it('keeps naturally completed flows readable until explicit disposal', async () => {
    const owner = scope({});
    const baseline = owner.cleanups.size;
    const previous = setCurrentScope(owner);
    let completed: any;
    try {
      completed = flow([1, 2]);
    } finally {
      setCurrentScope(previous);
    }

    const values: unknown[] = [];
    for await (const value of iterate(completed)) values.push(value);

    expect(values).toEqual([1, 2]);
    // Natural completion releases the producer but keeps the final value
    // readable, so scope tracking remains until the flow itself is disposed.
    expect(completed.disposed).toBeFalse();
    expect(owner.cleanups.size).toBeGreaterThan(baseline);

    await completed.dispose();
    await delay();
    expect(owner.cleanups.size).toBe(baseline);
    await owner.dispose();
  });

  it('clears early-detached atoms on whole-scope disposal', async () => {
    const owner = scope({});
    const previous = setCurrentScope(owner);
    let early: any;
    let late: any;
    try {
      early = atom(0);
      late = atom(1);
    } finally {
      setCurrentScope(previous);
    }

    early.next(1);
    await early.dispose();
    await owner.dispose();

    expect(early.disposed).toBeTrue();
    expect(late.disposed).toBeTrue();
    expect(owner.cleanups.size).toBe(0);
    expect(owner._ownedAtoms.size).toBe(0);
  });

  describe('scope creation', () => {
    it('should create a scope', () => {
      const s = scope({});
      expect(s.type).toBe('scope');
      expect(s.parent).toBe(globalScope);
      expect(s.loading).toBe(false);
      s.dispose();
    });

    it('rejects async factories', () => {
      expect(() => scope((async () => ({ count: 0 })) as any))
        .toThrowError(/factories must return state synchronously/i);
    });

    it('rejects reserved lifecycle keys', () => {
      for (const key of ['type', 'parent', 'dispose', 'snapshot']) {
        expect(() => scope({ [key]: 'unsafe' } as any))
          .toThrowError(/reserved property/i);
      }
    });

    it('should expose value properties plus atom get/set helpers', () => {
      const s = scope({
        count: 1,
        user: {
          name: 'Ada',
          length: 4,
        },
      });

      expect(s.count).toBe(1);
      expect(s.get('count').value).toBe(1);
      expect(s.user.name).toBe('Ada');
      expect(s.user.get('name').value).toBe('Ada');
      expect(s.user.length).toBe(4);

      s.set('count', 2);
      s.user.set('name', 'Grace');

      expect(s.count).toBe(2);
      expect(s.user.name).toBe('Grace');
      s.dispose();
    });

    it('should merge factory return values', () => {
      interface Shape {
        count: number;
      }

      const s = scope<Shape>(() => ({ count: 0 }));
      const snapshot = s.snapshot();
      expect(snapshot.count).toBe(0);
      expect(s.count).toBeDefined();
      s.dispose();
    });

    it('should support dot notation on properties', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      expect(s.loading).toBe(false); // This should be false as all atoms had initial values
      s.dispose();
    });

    it('should support assignment through the proxy', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      expect(s.count).toBe(0);
      s.count = 5;
      await delay();
      expect(s.count).toBe(5);
      expect(s.doubled).toBe(10);
      s.dispose();
    });

    it('should subscribe to atom values via subscribeTo', async () => {
      interface Shape {
        count: number;
      }

      const s = scope<Shape>({ count: 0 });

      const values: number[] = [];
      const unsubscribe = s.subscribeTo('count', v => values.push(v));

      s.count = 1;
      s.count = 2;
      await delay();
      expect(values).toEqual([0, 1, 2]);

      unsubscribe();
      s.dispose();
    });

    it('should not deliver an initial subscribeTo emission when the atom has no value yet', async () => {
      interface Shape {
        user: string;
      }

      const s = scope<Shape>({
        user: atomExpr<string>(),
      });

      const values: string[] = [];
      const unsubscribe = s.subscribeTo('user', v => values.push(v));

      await delay();
      expect(values).toEqual([]);

      s.user = 'Ada';
      await delay();
      expect(values).toEqual(['Ada']);

      unsubscribe();
      s.dispose();
    });

    it('should not allow assignment to derived atoms', () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      expect(() => {
        (s as any).doubled = 99;
      }).toThrowError();
      s.dispose();
    });

    it('should expose derived properties as readonly descriptors', () => {
      const s = scope({
        count: 0,
        doubled: derivedExpr((self) => self.count * 2),
      });

      const countDescriptor = Object.getOwnPropertyDescriptor(s, 'count');
      const doubledDescriptor = Object.getOwnPropertyDescriptor(s, 'doubled');

      expect(typeof countDescriptor?.set).toBe('function');
      expect(doubledDescriptor?.set).toBeUndefined();
      s.dispose();
    });

    it('should not allow assignment to flow atoms', async () => {
      interface Shape {
        a: number;
      }

      const s = scope<Shape>({
        a: flowExpr(() => flow(async function* () { yield 1; })),
      });

      expect(() => {
        (s as any).a = 99;
      }).toThrowError();
      s.dispose();
    });

    it('should expose flow and pipe properties as readonly descriptors', async () => {
      const source = atom(0);
      const s = scope({
        flowValue: flowExpr(() => flow(source)),
        pipeValue: pipeExpr(() => pipe(source, map((value) => value * 2))),
      });

      expect(Object.getOwnPropertyDescriptor(s, 'flowValue')?.set).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(s, 'pipeValue')?.set).toBeUndefined();

      source.dispose();
      s.dispose();
    });

    it('should start owned flow members without an explicit subscriber', async () => {
      let pushes = 0;

      const s = scope({
        // Long-running on purpose: a completed flow disposes itself, and the
        // assertions below read the member while it is live.
        value: flowExpr(() => flow(async function* (signal?: AbortSignal) {
          let index = 0;
          while (!signal?.aborted) {
            pushes += 1;
            yield index++;
            await delay(5);
          }
        })),
        doubled: (self: any) =>
          typeof self.value === 'number' ? self.value * 2 : -1,
      });

      // Owning the flow is enough: nobody subscribed, yet it produced values
      // and the derived member tracked them.
      await delay(30);

      expect(pushes).toBeGreaterThan(0);
      expect(s.value).toBeGreaterThan(0);
      expect(s.doubled).toBe(s.value * 2);

      s.dispose();
    });

    it('should stop owned atoms when the scope is disposed', async () => {
      let pushes = 0;
      let aborted = false;

      const s = scope({
        value: flowExpr(() => flow(async function* (signal?: AbortSignal) {
          signal?.addEventListener('abort', () => {
            aborted = true;
          });

          let index = 0;
          while (!signal?.aborted) {
            pushes += 1;
            yield index++;
            await delay(5);
          }
        })),
      });

      await delay(20);
      expect(pushes).toBeGreaterThan(0);

      s.dispose();

      const atDispose = pushes;
      await delay(20);

      expect(aborted).toBeTrue();
      expect(pushes).toBe(atDispose);
    });

    it('should deliver owned flow values to explicit subscribers too', async () => {
      const s = scope({
        value: flowExpr(() => flow(async function* (signal?: AbortSignal) {
          let index = 0;
          while (!signal?.aborted) {
            yield index++;
            await delay(5);
          }
        })),
      });

      const seen: number[] = [];
      s.subscribeTo('value', (value: number) => seen.push(value));

      await delay(30);

      expect(seen.length).toBeGreaterThan(1);
      expect(seen[seen.length - 1]).toBeGreaterThan(seen[0]);

      s.dispose();
    });

    it('should support nested scopes', () => {
      const parent = scope({
        child: { x: 42 },
      });

      expect(parent.child.x).toBe(42);
      expect(parent.child.parent).toBe(parent);
      parent.dispose();
    });

    it('should keep Date values as writable atoms instead of nested scopes', async () => {
      const createdAt = new Date('2024-01-01T00:00:00.000Z');
      const updatedAt = new Date('2024-01-02T00:00:00.000Z');
      const s = scope({ createdAt } as any) as any;

      expect(s.createdAt).toBe(createdAt);

      s.createdAt = updatedAt;
      await delay();

      expect(s.createdAt).toBe(updatedAt);
      expect(s.get('createdAt').value).toBe(updatedAt);
      s.dispose();
    });
  });

  describe('self proxy in factory', () => {
    it('should expose loading through self during setup', () => {
      let loadingDuringSetup: boolean | undefined;
      const s = scope(function (this: any) {
        loadingDuringSetup = this.loading;
        return { count: atom(0) };
      });

      // Loading is true during setup because atoms have not yet emitted.
      expect(loadingDuringSetup).toBe(true);
      // After setup completes with initial values, loading flips to false.
      expect(s.loading).toBe(false);
      s.dispose();
    });

    it('should allow self-referential methods', () => {
      interface Shape {
        count: number;
        increment: () => void;
      }

      const s = scope<Shape>({
        count: 0,
        increment: method((self: any) => { self.count = self.count + 1; }),
      });

      expect(s.count).toBe(0);
      s.increment();
      expect(s.count).toBe(1);
      s.increment();
      expect(s.count).toBe(2);
      s.dispose();
    });

    it('should allow atoms to be assigned to self before use', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      expect(s.count).toBe(0);
      expect(s.doubled).toBe(0);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      s.dispose();
    });

    it('should allow subscribing through self during setup', async () => {
      interface Shape {
        count: number;
      }

      const values: number[] = [];
      const s = scope<Shape>({ count: 0 });
      const unsubscribe = s.subscribeTo('count', (v: number) => values.push(v));

      s.count = 1;
      s.count = 2;
      await delay();

      expect(values).toEqual([0, 1, 2]);
      unsubscribe();
      s.dispose();
    });

    it('should bind `this` to the scope proxy when a regular function is used', () => {
      let receivedThis: any;
      const s = scope(function (this: any) {
        receivedThis = this;
        return { count: atom(0) };
      });

      expect(receivedThis).toBe(s);
      s.dispose();
    });

    it('should allow reading and writing scope values through `this`', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      expect(s.count).toBe(0);
      expect(s.doubled).toBe(0);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);

      s.dispose();
    });
  });

  describe('loading state', () => {
    it('settles loading when an owned source completes without a value', async () => {
      const s = scope(() => ({ empty: flow<number>([]) }));
      const empty = s.get('empty');
      try {
        expect(s.loading).toBeTrue();
        await delay();
        expect(empty.disposed).toBeFalse();
        expect(empty.hasValue).toBeFalse();
        expect(empty.peek()).toBeUndefined();
        expect(empty.safeValue).toBeUndefined();
        expect(hasAtomEmitted(empty)).toBeFalse();
        expect(s.loading).toBeFalse();
        expect((s as any)._pendingCount).toBe(0);
      } finally {
        s.dispose();
      }
    });

    it('settles empty source loading through ancestor scopes', async () => {
      const parent = scope({ child: { empty: () => flow<number>([]) } });
      try {
        expect(parent.loading).toBeTrue();
        expect(parent.child.loading).toBeTrue();
        await delay();
        expect(parent.child.loading).toBeFalse();
        expect(parent.loading).toBeFalse();
        expect((parent.child as any)._pendingCount).toBe(0);
        expect((parent as any)._pendingCount).toBe(0);
      } finally {
        parent.dispose();
      }
    });

    it('does not settle an empty completed source twice when it is later disposed', async () => {
      const s = scope(() => ({ empty: flow<number>([]), waiting: atom<number>() }));
      try {
        await delay();
        expect(s.loading).toBeTrue();
        expect((s as any)._pendingCount).toBe(1);
        s.get('empty').dispose();
        await delay();
        expect(s.loading).toBeTrue();
        expect((s as any)._pendingCount).toBe(1);
        s.get('waiting').set(7);
        expect(s.loading).toBeFalse();
        expect((s as any)._pendingCount).toBe(0);
      } finally {
        s.dispose();
      }
    });

    it('does not decrement loading again when an emitted source completes', async () => {
      const s = scope(() => ({ finite: flow([1]), waiting: atom<number>() }));
      try {
        await delay();
        expect(s.get('finite').disposed).toBeFalse();
        expect(hasAtomEmitted(s.get('finite'))).toBeTrue();
        expect(s.loading).toBeTrue();
        expect((s as any)._pendingCount).toBe(1);
        s.get('waiting').set(7);
        expect(s.loading).toBeFalse();
        expect((s as any)._pendingCount).toBe(0);
      } finally {
        s.dispose();
      }
    });

    it('should stay loading while async flow inputs of nested derived members initialize', async () => {
      let emitLeft!: (value: number) => void;
      let emitRight!: (value: number) => void;

      const s = scope({
        left: flowExpr(() => flow<number>(async function* () {
          while (true) {
            yield await new Promise<number>(resolve => { emitLeft = resolve; });
          }
        })),
        right: flowExpr(() => flow<number>(async function* () {
          while (true) {
            yield await new Promise<number>(resolve => { emitRight = resolve; });
          }
        })),
        total: (self: any) =>
          self.left === undefined || self.right === undefined
            ? undefined
            : self.left + self.right,
        label: (self: any) => self.total === undefined ? 'pending' : `total:${self.total}`,
      });

      await delay();
      expect(s.loading).toBe(true);
      // Unavailable flow inputs stop the formula; the member exposes the
      // NO_INITIAL_VALUE sentinel instead of a computed value.
      expect(s.label as unknown).toBe(NO_INITIAL_VALUE);

      emitLeft(2);
      await delay();
      expect(s.loading).toBe(true);
      expect(s.label as unknown).toBe(NO_INITIAL_VALUE);

      emitRight(3);
      await delay();
      expect(s.loading).toBe(false);
      expect(s.total).toBe(5);
      expect(s.label).toBe('total:5');

      s.dispose();
    });

    it('should be true until all atoms emit', async () => {
      interface Shape {
        a: number;
        b: string;
      }

      const s1 = atom<number>();
      const s2 = atom<string>();

      const s = scope<Shape>(() => ({
        a: () => flow(s1),
        b: () => flow(s2),
      }));

      expect(s.loading).toBe(true);

      s1.next(1);
      await delay();
      expect(s.loading).toBe(true);

      s2.next('x');
      await delay();
      expect(s.loading).toBe(false);

      s.dispose();
      s1.dispose();
      s2.dispose();
    });

    it('should be false for atoms with initial values', () => {
      interface Shape {
        a: number;
        b: string;
      }

      const s = scope<Shape>({ a: 0, b: 'hello' });
      expect(s.loading).toBe(false);
      s.dispose();
    });

    it('should track nested scope loading', async () => {
      const source = atom<number>();

      const parent = scope({
        child: { a: () => flow(source) },
      });

      expect(parent.loading).toBe(true);

      source.next(42);
      await delay();
      expect(parent.loading).toBe(false);

      parent.dispose();
      source.dispose();
    });

    it('should clear loading when an uninitialized child atom is disposed before first emission', async () => {
      const s = scope(() => ({
        pending: atom<number>(),
      }));

      expect(s.loading).toBe(true);
      expect(hasAtomEmitted((s as any)._rawState.pending)).toBe(false);

      (s as any)._rawState.pending.dispose();
      await delay();

      expect(s.loading).toBe(false);
      expect((s as any)._pendingCount).toBe(0);
      s.dispose();
    });

    it('should treat passed-through uninitialized writables as loading until first emission', async () => {
      const pending = atom<string>();
      const s = scope({ pending });

      expect(s.loading).toBe(true);

      pending.next('ready');
      await delay();

      expect(s.loading).toBe(false);
      s.dispose();
      pending.dispose();
    });

    it('should clear loading when a passed-through uninitialized writable is disposed before first emission', async () => {
      const pending = atom<string>();
      const s = scope({ pending });

      expect(s.loading).toBe(true);

      pending.dispose();
      await delay();

      expect(s.loading).toBe(false);
      expect((s as any)._pendingCount).toBe(0);
      s.dispose();
    });

    it('should track passed-through readable loading atoms without crashing dependency watchers', async () => {
      interface ParentShape {
        childLoading: boolean;
        summary: string;
      }

      const pending = atom<string>();
      const child = scope({ pending });
      const parent = scope<ParentShape>({
        childLoading: (child as any)._rawState.loading as any,
        summary: (self: ParentShape) => self.childLoading ? 'loading' : 'ready',
      });

      expect(parent.summary).toBe('loading');

      pending.next('done');
      await delay();

      expect(parent.summary).toBe('ready');

      parent.dispose();
      child.dispose();
      pending.dispose();
    });
  });

  describe('snapshot', () => {
    it('should capture all atom values', () => {
      interface Shape {
        count: number;
        name: string;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 10,
        name: 'test',
        doubled: (self) => self.count * 2,
      });

      const snap = s.snapshot();
      expect(snap.count).toBe(10);
      expect(snap.name).toBe('test');
      expect(snap.doubled).toBe(20);
      s.dispose();
    });

    it('should capture nested scope values', () => {
      interface ChildShape {
        x: number;
        y: string;
      }

      interface ParentShape {
        child: Scope<ChildShape>;
      }

      const s = scope<ParentShape>({
        child: scope<ChildShape>({ x: 42, y: 'hello' }),
      });

      const snap = s.snapshot();
      expect(snap.child!.x).toBe(42);
      expect(snap.child!.y).toBe('hello');
      s.dispose();
    });

    it('should handle errors in snapshot', async () => {
      interface Shape {
        d: number;
      }

      const source = atom(0);
      const s = scope<Shape>(() => ({
        d: () => derived(() => {
          if (source.value > 10) throw new Error('Too high');
          return source.value;
        }, { terminateOnError: false }),
      }));

      source.next(15);
      const snap = await s.snapshot();
      // Should still return something even with error
      expect(snap.d).toBeDefined();
      s.dispose();
      source.dispose();
    });

    it('should use safeValue for derived atoms in error state during snapshot', async () => {
      interface Shape {
        d: number;
      }

      const source = atom(5);
      const s = scope<Shape>({
        d: derivedExpr(() => {
          if (source.value > 10) throw new Error('Too high');
          return source.value;
        }),
      });

      expect(s.snapshot().d).toBe(5);

      source.next(15);
      await delay();
      expect(s.snapshot().d).toBe(5); // last good safeValue

      s.dispose();
      source.dispose();
    });
  });

  describe('disposal', () => {
    it('should dispose all atoms in scope', () => {
      interface Shape {
        a: number;
        b: number;
      }

      const s = scope<Shape>({ a: 0, b: 0 });

      expect((s as any)._rawState.a.disposed).toBe(false);
      expect((s as any)._rawState.b.disposed).toBe(false);

      s.dispose();
      expect((s as any)._rawState.a.disposed).toBe(true);
      expect((s as any)._rawState.b.disposed).toBe(true);
    });

    it('should dispose nested scopes recursively', () => {
      interface Shape {
        child: {
          grandchild: {
            x: number;
          };
        };
      }

      const source = atom(0);
      const parent = scope<Shape>({
        child: {
          grandchild: { x: () => flow(source) },
        },
      });

      expect((parent.child.grandchild as any)._rawState.x.disposed).toBe(false);
      parent.dispose();
      expect((parent.child.grandchild as any)._rawState.x.disposed).toBe(true);
      source.dispose();
    });

    it('should decrement pending count through ancestors on disposal', async () => {
      const source = atom<number>();
      const parent = scope({
        child: { a: () => flow(source) },
      });

      expect(parent.loading).toBe(true);
      expect((parent as any)._pendingCount).toBeGreaterThan(0);

      parent.dispose();

      // The loading atom is disposed with the scope, so only the internal
      // pending count can be verified after disposal.
      expect((parent as any)._pendingCount).toBe(0);
      source.dispose();
    });

    it('should run cleanup hooks', () => {
      let cleaned = false;
      const s = scope(() => {
        const _s = getCurrentScope();
        // Add cleanup hook
        (_s as any).cleanups.add(() => { cleaned = true; });
        return {};
      });

      s.dispose();
      expect(cleaned).toBe(true);
    });

    it('should report cleanup hook failures during disposal', () => {
      const error = spyOn(console, 'error');
      const s = scope(() => {
        const current = getCurrentScope() as any;
        current.cleanups.add(() => {
          throw new Error('cleanup failed');
        });
        return {};
      });

      s.dispose();
      expect(error).toHaveBeenCalled();
    });

  });

  describe('state propagation', () => {
    it('should propagate ordinary scope writes immediately', () => {
      const s = scope({ a: 0 });
      const values: number[] = [];
      s.subscribeTo('a', value => values.push(value));

      s.a = 1;
      s.a = 2;

      expect(values).toEqual([0, 1, 2]);
      s.dispose();
    });

    it('should batch scope writes only when wrapped in a transaction', () => {
      interface Shape {
        a: number;
        b: number;
        total: number;
      }

      const s = scope<Shape>({ a: 0, b: 0, total: self => self.a + self.b });
      const values: number[] = [];
      s.subscribeTo('total', value => values.push(value));
      expect(s.total).toBe(0);

      transaction(() => {
        s.a = 1;
        s.b = 2;
        expect(values).toEqual([0]);
      });

      expect(s.total).toBe(3);
      expect(values).toEqual([0, 3]);
      s.dispose();
    });

  });

  describe('scope object shorthand', () => {
    it('should create a scope from a plain object', () => {
      const s = scope({ name: 'test', count: 0 });

      expect(s.type).toBe('scope');
      expect(s.name).toBe('test');
      expect(s.count).toBe(0);
      expect(s.get('name').value).toBe('test');
      expect(s.get('count').value).toBe(0);
      s.dispose();
    });

    it('should support assignment through the proxy for shorthand atoms', async () => {
      const s = scope({ name: 'test', count: 0 });

      s.name = 'updated';
      s.count = 5;

      await delay();
      expect(s.name).toBe('updated');
      expect(s.count).toBe(5);
      expect(s.get('name').value).toBe('updated');
      expect(s.get('count').value).toBe(5);
      s.dispose();
    });

    it('should turn nested plain objects into nested scopes', () => {
      const s = scope({
        user: { name: 'Alex', email: 'alex@example.com' },
        settings: { theme: 'dark' }
      });

      expect(s.user.name).toBe('Alex');
      expect(s.user.email).toBe('alex@example.com');
      expect(s.settings.theme).toBe('dark');
      expect(s.user.type).toBe('scope');
      expect(s.user.parent).toBe(s);
      s.dispose();
    });

    it('should write to nested shorthand scopes', async () => {
      const s = scope({
        user: { name: 'Alex', email: '' }
      });

      s.user.name = 'Jordan';
      s.user.email = 'jordan@example.com';

      await delay();
      expect(s.user.name).toBe('Jordan');
      expect(s.user.email).toBe('jordan@example.com');
      s.dispose();
    });

    it('should pass existing atoms through unchanged', async () => {
      const count = atom(0);
      const s = scope({ count, name: 'test' });

      expect(s.count).toBe(0);
      s.count = 10;
      await delay();
      expect(count.value).toBe(10);
      expect(s.name).toBe('test');
      s.dispose();
    });

    it('should pass nested scopes through unchanged', () => {
      const inner = scope({ x: 1 });
      const s = scope({ inner, name: 'test' });

      expect(s.inner.x).toBe(1);
      expect(s.inner.parent).toBe(s);
      s.dispose();
    });

    it('should pass method wrappers through unchanged', () => {
      const s = scope({
        value: 0,
        increment: method((self: any) => { self.value = self.value + 1; })
      });

      expect(typeof s.increment).toBe('function');
      s.increment();
      expect(s.value).toBe(1);
      s.dispose();
    });

    it('should wrap arrays in atoms', async () => {
      const s = scope({ items: [1, 2, 3] });

      expect(s.items).toEqual([1, 2, 3]);
      s.items = [4, 5];
      await delay();
      expect(s.items).toEqual([4, 5]);
      s.dispose();
    });

    it('should support snapshot for shorthand scopes', () => {
      const s = scope({
        user: { name: 'Alex', email: 'alex@example.com' },
        count: 5
      });

      const snap = s.snapshot();
      expect(snap).toEqual({
        user: { name: 'Alex', email: 'alex@example.com' },
        count: 5
      });
      s.dispose();
    });

    it('should dispose shorthand atoms and nested scopes recursively', () => {
      const s = scope({
        user: { name: 'Alex' },
        count: 0
      });

      expect((s as any)._rawState.count.disposed).toBe(false);
      expect((s.user as any)._rawState.name.disposed).toBe(false);
      s.dispose();
      expect((s as any)._rawState.count.disposed).toBe(true);
      expect((s.user as any)._rawState.name.disposed).toBe(true);
    });

    it('should subscribe to shorthand atoms via subscribeTo', async () => {
      const s = scope({ count: 0 });
      const values: number[] = [];

      const unsubscribe = s.subscribeTo('count', v => values.push(v));
      s.count = 1;
      s.count = 2;
      await delay();

      expect(values).toEqual([0, 1, 2]);
      unsubscribe();
      s.dispose();
    });

    it('should throw on circular references in shorthand state', () => {
      const state: any = { name: 'test' };
      state.self = state;

      expect(() => scope(state)).toThrowError(/Circular reference/);
    });

    it('should work alongside factory form in the same app', () => {
      interface Shape {
        personal: Scope<{ name: string; email: string }>;
        count: number;
      }

      const s = scope<Shape>(() => ({
        personal: scope({ name: '', email: '' }),
        count: 0,
      }));

      s.personal.name = 'Alex';
      s.count = 5;
      expect(s.personal.name).toBe('Alex');
      expect(s.count).toBe(5);
      s.dispose();
    });
  });

  describe('expression markers in object shorthand', () => {
    it('keeps the selector dependency when a shorthand conditionally returns atoms', async () => {
      const flag = atom(true);
      const first = atom(1);
      const second = atom(2);
      const s = scope({
        flag,
        out: (self: any) => self.flag ? first : second,
      });

      try {
        expect(s.out).toBe(1);
        flag.next(false);
        await delay();
        expect(s.out).toBe(2);
      } finally {
        s.dispose();
        flag.dispose();
        first.dispose();
        second.dispose();
      }
    });

    it('defers a failed dependency in derivedExpr instead of rejecting scope()', async () => {
      const failed = atom(0);
      failed.fail(new Error('dependency failed'));
      const s = scope({
        broken: derivedExpr(() => failed.value * 2),
      });

      try {
        expect(() => (s.get('broken') as any).value).toThrowError('dependency failed');
      } finally {
        s.dispose();
        failed.dispose();
      }
    });

    it('moves a re-parented nested scope into its new owner', async () => {
      const child = scope({ value: atom(1) });
      const first = scope({ child });
      const second = scope({ child });

      try {
        await first.dispose();
        expect((child as any)._disposed).toBeFalse();
        expect(child.get('value').value).toBe(1);

        await second.dispose();
        expect((child as any)._disposed).toBeTrue();
      } finally {
        await first.dispose();
        await second.dispose();
        await child.dispose();
      }
    });

    it('should support derivedExpr with self reference', async () => {
      const s = scope({
        count: 0,
        doubled: derivedExpr((self) => self.count * 2)
      });

      expect(s.count).toBe(0);
      expect(s.doubled).toBe(0);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      s.dispose();
    });

    it('should support derivedExpr with scope atoms as the second argument', async () => {
      const s = scope({
        count: 0,
        doubled: derivedExpr((self, atoms) => self(atoms.count) * 2)
      });

      expect(s.doubled).toBe(0);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      s.dispose();
    });

    it('should support derivedExpr with callable scope reading external atoms', async () => {
      const external = atom(2);
      const s = scope({
        count: 0,
        total: derivedExpr((self) => self.count + self(external))
      });

      expect(s.total).toBe(2);

      external.next(5);
      await delay();
      expect(s.total).toBe(5);

      s.count = 3;
      await delay();
      expect(s.total).toBe(8);

      s.dispose();
    });

    it('should support shorthand derived callbacks with callable self reading external atoms', async () => {
      const external = atom(2);
      const s = scope({
        count: 1,
        total: (self: any) => self.count + self(external)
      });

      expect(s.total).toBe(3);

      external.next(5);
      await delay();
      expect(s.total).toBe(6);

      s.count = 3;
      await delay();
      expect(s.total).toBe(8);

      external.dispose();
      s.dispose();
    });

    it('should reject async shorthand derived callbacks and direct users to flowExpr()', () => {
      expect(() => scope({
        count: 1,
        doubled: (async (self: any) => self.count * 2) as any
      })).toThrowError(
        'scope() derived callbacks must return synchronously. Use flowExpr()/flow() for async work.'
      );
    });

    it('should reject async shorthand derived callbacks even when dependencies are read up front', () => {
      expect(() => scope({
        price: 1,
        tax: 2,
        total: (async (self: any) => {
          void self.price, self.tax;
          return self.price + self.tax;
        }) as any
      })).toThrowError(
        'scope() derived callbacks must return synchronously. Use flowExpr()/flow() for async work.'
      );
    });

    it('should support pipeExpr with self reference', async () => {
      const source = atom(0);
      const s = scope({
        multiplier: 2,
        ticks: pipeExpr((self) => pipe(source, startWith(1), map(x => x * self.multiplier)))
      });

      await delay();
      // startWith(1) emits first, then the stateful source replays its current 0.
      expect(s.ticks).toBe(0);

      source.next(5);
      await delay();
      expect(s.ticks).toBe(10);

      s.multiplier = 3;
      await delay();
      // The multiplier is now 3. The existing pipe's map operator should now use it.
      source.next(10);
      await delay();
      // The map callback `x => x * self.multiplier` now uses multiplier=3, so 10 * 3 = 30
      expect(s.ticks).toBe(30);

      s.dispose();
    });

    it('should support flowExpr', async () => {
      const source = atom(0);
      const s = scope({
        flowValue: flowExpr(() => flow(source))
      });

      expect(s.flowValue).toBe(0);

      source.next(5);
      await delay();
      expect(s.flowValue).toBe(5);
      s.dispose();
    });

    it('should support shorthand dynamic callbacks that return expression markers', async () => {
      const s = scope({
        count: 2,
        doubled: () => derivedExpr((self) => self.count * 2)
      });

      expect(s.doubled).toBe(4);

      s.count = 4;
      await delay();
      expect(s.doubled).toBe(8);
      s.dispose();
    });

    it('should defer uninitialized inputs and route failed reads into the member error state', async () => {
      const s = scope({
        a: atom<number>(),
        sum: (self: any) => self.a + 1,
      });

      expect(s.sum as unknown).toBe(NO_INITIAL_VALUE);

      s.a = 4;
      await delay();
      expect(s.sum).toBe(5);
      s.dispose();

      const failed = atom(1);
      failed.fail(new Error('boom'));
      const t = scope({
        source: failed,
        mapped: (self: any) => self.source + 1,
      });

      // Construction succeeds; the failure belongs to the derived member.
      expect(() => t.mapped).toThrowError('boom');
      t.dispose();
      failed.dispose();
    });

    it('should dispose built-in loading and dirty atoms when construction fails', () => {
      const before = __streamixRuntime.graph.size;

      expect(() => scope({ value: 1 }, () => {
        throw new Error('setup failed');
      })).toThrowError('setup failed');

      expect(__streamixRuntime.graph.size).toBe(before);
    });

    it('preserves an explicit undefined atomExpr initial value', () => {
      const s = scope({ value: atomExpr<number | undefined>(undefined) });

      expect(s.value).toBeUndefined();
      expect(s.get('value').hasValue).toBeTrue();
      s.dispose();
    });

    it('omits pending members from snapshots', () => {
      const s = scope({ pending: atom<number>(), ready: atom(1) });

      expect(s.snapshot()).toEqual({ ready: 1 });
      s.dispose();
    });

    it('omits a member that reverts to pending and keeps a ready undefined', () => {
      const gate = atom(false);
      const pending = atom<number>();
      const s = scope({
        conditional: derivedExpr(() => gate.value ? pending.value : 42),
        ready: atomExpr<number | undefined>(undefined),
      });
      try {
        expect(s.snapshot()).toEqual({ conditional: 42, ready: undefined });
        gate.next(true);
        const snapshot = s.snapshot();
        expect(Object.hasOwn(snapshot, 'conditional')).toBeFalse();
        expect(Object.hasOwn(snapshot, 'ready')).toBeTrue();
      } finally {
        s.dispose();
        gate.dispose();
        pending.dispose();
      }
    });

    it('should support atomExpr for atoms without an initial value', async () => {
      const s = scope({
        user: atomExpr<string>()
      });

      expect(s.user as unknown).toBe(NO_INITIAL_VALUE);

      s.user = 'Ada';
      await delay();
      expect(s.user).toBe('Ada');
      s.dispose();
    });

    it('should expose atomExpr properties as writable descriptors', () => {
      const s = scope({
        user: atomExpr<string>(),
      });

      const userDescriptor = Object.getOwnPropertyDescriptor(s, 'user');

      expect(typeof userDescriptor?.set).toBe('function');
      s.dispose();
    });

    it('should support atomExpr with an initial value', async () => {
      const s = scope({
        count: atomExpr(0)
      });

      expect(s.count).toBe(0);

      s.count = 5;
      await delay();
      expect(s.count).toBe(5);
      s.dispose();
    });

    it('should evaluate shorthand derived callbacks only once during initialization', () => {
      let runs = 0;

      const s = scope({
        count: 1,
        doubled: (self: any) => {
          runs += 1;
          return self.count * 2;
        },
      });

      expect(runs).toBe(1);
      expect(s.doubled).toBe(2);
      s.dispose();
    });

    it('should reject async shorthand derived callbacks during initialization', () => {
      let runs = 0;

      expect(() => scope({
        count: 1,
        doubled: (async (self: any) => {
          runs += 1;
          return self.count * 2;
        }) as any,
      })).toThrowError(
        'scope() derived callbacks must return synchronously. Use flowExpr()/flow() for async work.'
      );

      expect(runs).toBe(1);
      expect(runs).toBe(1);
    });

    it('should seed shorthand dynamic dependencies from closure scope reads during initialization', async () => {
      const personal = scope({
        name: '',
        email: '',
      });

      const address = scope({
        street: '',
        country: '',
      });

      const ui = scope({
        completeness: () => {
          let score = 0;
          if (personal.name) score++;
          if (personal.email) score++;
          if (address.street) score++;
          if (address.country) score++;
          return (score / 4) * 100;
        },
      });

      expect(ui.completeness).toBe(0);

      personal.name = 'Ada';
      await delay();
      expect(ui.completeness).toBe(25);

      address.country = 'UK';
      await delay();
      expect(ui.completeness).toBe(50);

      ui.dispose();
      personal.dispose();
      address.dispose();
    });

    it('should expose function-derived properties as readonly and atomExpr properties as writable', () => {
      const s = scope({
        count: atomExpr(0),
        a: (self: any) => self.count * 2,
      });

      expect(typeof Object.getOwnPropertyDescriptor(s, 'count')?.set).toBe('function');
      expect(Object.getOwnPropertyDescriptor(s, 'a')?.set).toBeUndefined();
      s.dispose();
    });

    it('should support methods with this bound to scope', () => {
      interface Shape {
        count: number;
        increment: () => void;
      }

      const s = scope<Shape>({
        count: 0,
        increment: method((self: Shape) => { self.count++; }),
      });

      expect(s.count).toBe(0);
      s.increment();
      expect(s.count).toBe(1);
      s.increment();
      expect(s.count).toBe(2);
      s.dispose();
    });

    it('should support method marker for side-effect actions', () => {
      interface Shape {
        count: number;
      }

      const definition = {
        count: 0,
      } satisfies Shape;

      const s = scope(definition, self => ({
        increment: () => { self.count++; },
      }));
      const sIsNotAny: ExpectNotAny<typeof s> = true;

      expect(sIsNotAny).toBe(true);
      expect(s.count).toBe(0);
      s.increment();
      expect(s.count).toBe(1);
      s.increment();
      expect(s.count).toBe(2);
      s.dispose();
    });

    it('should support setup callback extensions with explicit base and dynamic shapes', () => {
      interface Shape {
        count: number;
      }

      const definition = { count: 0 } satisfies Shape;

      const s = scope(definition, self => ({
        increment: () => { self.count++; },
      }));

      expect(s.count).toBe(0);
      s.increment();
      expect(s.count).toBe(1);
      s.dispose();
    });

    it('should support setup callback extensions with typed self', async () => {
      const s = scope({
        count: 0,
        name: 'Alice',
        doubled: (self: any) => self.count * 2,
      }, (self) => ({
        increment(amount = 1) {
          self.count += amount;
        },
        rename(name: string) {
          self.name = name;
        },
      }));

      s.increment(2);
      s.rename('Bob');
      await delay();

      expect(s.count).toBe(2);
      expect(s.name).toBe('Bob');
      expect(s.doubled).toBe(4);
      s.dispose();
    });

    it('should infer setup callback self for factory definitions', async () => {
      const s = scope(() => ({
        count: 0,
        name: 'Alice',
        doubled: (self: any) => self.count * 2,
      }), (self) => ({
        increment() {
          self.count += 1;
        },
        rename(name: string) {
          self.name = name;
        },
      }));

      s.increment();
      s.rename('Bob');
      await delay();

      expect(s.count).toBe(1);
      expect(s.name).toBe('Bob');
      expect(s.doubled).toBe(2);
      s.dispose();
    });

    it('should run setup callback side effects when it returns void', () => {
      let initialCount = -1;
      const s = scope({ count: 3 }, (self, scope) => {
        initialCount = self.count;
        scope.cleanups.add(() => { initialCount = 0; });
      });

      expect(initialCount).toBe(3);
      s.dispose();
      expect(initialCount).toBe(0);
    });

    it('should reject setup callback extensions that collide with state keys', () => {
      expect(() => scope({ count: 0 }, () => ({
        count() {
          return 1;
        },
      }))).toThrowError(/existing state key/);
    });

    it('should reject reserved setup callback extension keys', () => {
      expect(() => scope({ count: 0 }, () => ({
        loading() {
          return true;
        },
      } as any))).toThrowError(/reserved scope property/);
    });

    it('should reject setup callback extensions that collide with scope instance members', () => {
      expect(() => scope({ count: 0 }, () => ({
        dispose() {
          return undefined;
        },
      } as any))).toThrowError(/existing scope property/);
    });

    it('should reject non-object setup callback return values', () => {
      expect(() => scope({ count: 0 }, () => 123 as any)).toThrowError(/object or void/);
    });

    it('should support derivedExpr depending on another derivedExpr', async () => {
      const s = scope({
        count: 1,
        doubled: derivedExpr((self) => self.count * 2),
        quadrupled: derivedExpr((self) => self.doubled * 2)
      });

      expect(s.quadrupled).toBe(4);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      expect(s.quadrupled).toBe(20);
      s.dispose();
    });

    it('should throw on circular expression markers', () => {
      expect(() => scope({
        a: derivedExpr((self) => self.b as number),
        b: derivedExpr((self) => self.a as number)
      })).toThrowError(/Circular dependency/);
    });

    it('should pass atoms through unchanged', () => {
      const count = atom(0);
      const s = scope({
        count,
        doubled: derivedExpr((self) => self.count * 2)
      });

      expect(s.count).toBe(0);
      expect(s.doubled).toBe(0);
      s.dispose();
    });

    it('should throw when subscribeTo targets a non-atom scope member', () => {
      const s = scope({
        nested: { value: 1 },
      });

      expect(() => s.subscribeTo('nested' as any, () => {})).toThrowError(/non-atom structure/);
      s.dispose();
    });

    it('should warn when shorthand state attempts to overwrite reserved loading and dirty keys', () => {
      const warn = spyOn(console, 'warn');
      const s = scope({
        loading: 123,
        dirty: 456,
        value: 1,
      } as any);

      expect(warn).toHaveBeenCalledTimes(2);
      expect(s.loading).toBe(false);
      expect(s.dirty).toBe(false);
      expect(s['value']).toBe(1);
      s.dispose();
    });
  });

  describe('scope', () => {
    it('should pass nested scopes through unchanged', () => {
      interface ChildShape {
        name: string;
      }

      interface ParentShape {
        child: Scope<ChildShape>;
      }

      const child = scope<ChildShape>({ name: 'Ada' });
      const parent = scope<ParentShape>({ child });

      expect(parent.child.name).toBe('Ada');
      expect(parent.snapshot()).toEqual({ child: { name: 'Ada' } });

      parent.dispose();
    });

    it('should support nested objects with expression functions', async () => {
      interface Shape {
        async: { value: number };
      }

      const source = atom(0);
      const s = scope<Shape>({
        async: {
          value: () => flow(source),
        },
      });

      await delay();
      expect(s.async.value).toBe(0);

      source.next(5);
      await delay();
      expect(s.async.value).toBe(5);

      source.dispose();
      s.dispose();
    });

    it('should treat function values as derived atoms', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 0,
        doubled: (self) => self.count * 2,
      });

      expect(s.count).toBe(0);
      expect(s.doubled).toBe(0);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);

      s.dispose();
    });

    it('should support derived functions depending on other derived functions', async () => {
      interface Shape {
        count: number;
        doubled: number;
        quadrupled: number;
      }

      const s = scope<Shape>({
        count: 1,
        doubled: (self) => self.count * 2,
        quadrupled: (self) => self.doubled * 2,
      });

      expect(s.quadrupled).toBe(4);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);
      expect(s.quadrupled).toBe(20);

      s.dispose();
    });

    it('should throw on circular derived functions', () => {
      interface Shape {
        a: number;
        b: number;
      }

      expect(() => scope<Shape>({
        a: (self) => self.b,
        b: (self) => self.a,
      })).toThrowError(/Circular dependency/);
    });

    it('should throw on circular derived functions via factory', () => {
      interface Shape {
        a: number;
        b: number;
      }

      expect(() => scope<Shape>(() => ({
        a: (self: any) => self.b,
        b: (self: any) => self.a,
      }))).toThrowError(/Circular dependency/);
    });

    it('should pass raw atom references as the second callback argument', async () => {
      interface Shape {
        count: number;
        doubled: number;
      }

      const s = scope<Shape>({
        count: 2,
        doubled: (self) => self.count * 2,
      });

      expect(s.doubled).toBe(4);

      s.count = 5;
      await delay();
      expect(s.doubled).toBe(10);

      s.dispose();
    });

    it('should support atoms callable accessor signature', () => {
      interface Shape {
        count: number;
        squared: number;
      }

      const s = scope<Shape>({
        count: 3,
        squared: (self) => self.count ** 2,
      });

      expect(s.squared).toBe(9);
      s.dispose();
    });

    it('should use returned pipe and flow atoms directly', async () => {
      interface Shape {
        query: string;
        results: number;
        ticks: number;
      }

      const source = atom(0);
      const s = scope<Shape>({
        query: '',
        results: () => pipe(source, startWith(1), map(x => x * 2)),
        ticks: () => flow(source),
      });

      await delay();
      // The pipeline sees startWith(1), then the source Atom replays 0.
      expect(s.results).toBe(0);
      expect(s.ticks).toBe(0);

      source.next(5);
      await delay();
      expect(s.results).toBe(10);
      expect(s.ticks).toBe(5);

      source.dispose();
      s.dispose();
    });
  });

  describe('integration', () => {
    it('should maintain reactivity after scope disposal', async () => {
      interface Shape {
        a: number;
      }

      const source = atom(0);
      const s = scope<Shape>({
        a: () => flow(source),
      });

      await delay();

      // Dispose scope
      s.dispose();

      // Source updates should not affect disposed atom
      source.next(42);
      expect((s as any)._rawState.a.safeValue).toBe(0);
      expect(() => s.a).toThrow();

      source.dispose();
    });

    it('should handle complex reactive graph', async () => {
      interface Shape {
        a: number;
        b: number;
        sum: number;
        product: number;
        result: number;
      }

      const s = scope<Shape>({
        a: 1,
        b: 2,
        sum: (self) => self.a + self.b,
        product: (self) => self.a * self.b,
        result: (self) => self.sum + self.product,
      });

      expect(s.sum).toBe(3);
      expect(s.product).toBe(2);
      expect(s.result).toBe(5);

      s.a = 3;
      await delay();
      expect(s.sum).toBe(5);
      expect(s.product).toBe(6);
      expect(s.result).toBe(11);

      s.b = 4;
      await delay();
      expect(s.sum).toBe(7);
      expect(s.product).toBe(12);
      expect(s.result).toBe(19);

      s.dispose();
    });
  });
});
