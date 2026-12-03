import { atom, createOperator, derived, DONE, filter, flow, from, iterate, map, pipe, type AtomValue } from '@epikodelabs/streamix';

function assertType<_T extends true>(): void {}

async function collect<T>(source: AsyncIterable<T>, count: number): Promise<T[]> {
    const results: T[] = [];
    for await (const value of source) {
        results.push(value);
        if (results.length >= count) break;
    }
    return results;
}

describe('pipe', () => {
    it('defers source acquisition and operator application until the first consumer', async () => {
        const next = jasmine.createSpy('next').and.returnValues(
            Promise.resolve({ done: false, value: 1 }), Promise.resolve(DONE),
        );
        const release = jasmine.createSpy('return').and.resolveTo(DONE);
        const acquire = jasmine.createSpy('acquire').and.returnValue({ next, return: release });
        const install = jasmine.createSpy('apply').and.callFake((source: AsyncIterator<number>) => ({
            next: () => source.next(),
        }));
        const source: AsyncIterable<number> = { [Symbol.asyncIterator]: acquire };
        const op = createOperator<number, number>('probe', install);
        const unused = pipe(source, op);
        const unopened = unused[Symbol.asyncIterator]();
        await Promise.resolve();
        expect(acquire).not.toHaveBeenCalled();
        expect(install).not.toHaveBeenCalled();
        await unopened.return?.();
        await unused.dispose();
        expect(acquire).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();

        const active = pipe(source, op);
        const a = active[Symbol.asyncIterator]();
        const b = active[Symbol.asyncIterator]();
        try {
            const first = a.next();
            const second = b.next();
            expect(await first).toEqual({ done: false, value: 1 });
            expect(await second).toEqual({ done: false, value: 1 });
            expect(await a.next()).toEqual(DONE);
            expect(await b.next()).toEqual(DONE);
            expect(acquire).toHaveBeenCalledTimes(1);
            expect(install).toHaveBeenCalledTimes(1);
            expect(release).toHaveBeenCalledTimes(1);
        } finally {
            await a.return?.();
            await b.return?.();
            await active.dispose();
        }
    });

    it('surfaces a source acquisition error only when consumed', async () => {
        const failure = new Error('acquisition failed');
        const acquire = jasmine.createSpy('acquire').and.throwError(failure);
        const result = pipe({ [Symbol.asyncIterator]: acquire } as AsyncIterable<number>);
        const iterator = result[Symbol.asyncIterator]();
        try {
            expect(acquire).not.toHaveBeenCalled();
            await expectAsync(iterator.next()).toBeRejectedWith(failure);
            expect(acquire).toHaveBeenCalledTimes(1);
        } finally {
            await iterator.return?.();
            await result.dispose();
        }
    });

    it('closes both the rejected operator iterator and its input on activation', async () => {
        const dependency = atom(1);
        const close = jasmine.createSpy('close').and.resolveTo(DONE);
        const source = {
            [Symbol.asyncIterator]: () => ({ next: async () => DONE, return: close }),
        };
        const release = jasmine.createSpy('release').and.resolveTo(DONE);
        const stateful = createOperator<number, number>('stateful', () => {
            void dependency.value;
            return { next: async () => DONE, return: release };
        });
        try {
            const result = pipe(source, stateful);
            const iterator = result[Symbol.asyncIterator]();
            try {
                await expectAsync(iterator.next()).toBeRejectedWithError(/stateful/i);
            } finally {
                await iterator.return?.();
                await result.dispose();
            }
            expect(release).toHaveBeenCalledTimes(1);
            expect(close).toHaveBeenCalledTimes(1);
        } finally {
            dependency.dispose();
        }
    });

    it('can pass the result of one pipe as the input of another', async () => {
        const source = from([1, 2, 3, 4, 5]);
        const doubled = pipe(source, map((value) => value * 2));
        const evens = pipe(doubled, filter((value) => value % 4 === 0));
        const results: number[] = [];
        for await (const value of iterate(evens)) {
            results.push(value);
        }
        expect(results).toEqual([4, 8]);
    });
    it('can chain pipe calls via an intermediate variable', async () => {
        const source = from([1, 2, 3, 4]);
        const incremented = pipe(source, map((value) => value + 1));
        const result = pipe(incremented, filter((value) => value > 2));
        const results: number[] = [];
        for await (const value of iterate(result)) {
            results.push(value);
        }
        expect(results).toEqual([3, 4, 5]);
    });
    it('can combine atoms of different types into a tuple', async () => {
        type AssertEqual<T, U> = [T] extends [U] ? ([U] extends [T] ? true : false) : false;
        const name = atom('Alice');
        const age = atom(30);
        const active = atom(true);
        const combined = pipe([name, age, active]);
        type CombinedValue = AtomValue<typeof combined>;
        type _Inferred = AssertEqual<CombinedValue, [string, number, boolean]>;
        assertType<_Inferred>();

        const received: CombinedValue[] = [];
        const initial = Promise.withResolvers<void>();
        const stop = combined.subscribe(value => {
            received.push(value);
            initial.resolve();
        });
        try {
            await initial.promise;
            expect(received).toEqual([['Alice', 30, true]]);
            const pending = collect(combined, 4);
            name.next('Bob');
            age.next(31);
            active.next(false);
            expect(await pending).toEqual([
                ['Alice', 30, true],
                ['Bob', 30, true],
                ['Bob', 31, true],
                ['Bob', 31, false],
            ]);
        } finally {
            await stop();
            await combined.dispose();
        }
    });

    it('keeps an explicitly undefined final emission from a completed source', async () => {
        const completed = atom<number | undefined>(undefined);
        await completed.dispose();
        const other = atom(2);
        const tuple = pipe([completed, other]);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            expect(await iterator.next()).toEqual({ value: [undefined, 2], done: false });
            other.next(3);
            expect(await iterator.next()).toEqual({ value: [undefined, 3], done: false });
        } finally {
            await iterator.return?.();
            await tuple.dispose();
            await other.dispose();
        }
    });

    it('does not subscribe to tuple inputs before consumption', async () => {
        const a = atom(1);
        const b = atom(2);
        const tuple = pipe([a, b]);
        expect(a.subscriberCount).toBe(0);
        expect(b.subscriberCount).toBe(0);
        a.next(3);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            expect(await iterator.next()).toEqual({ value: [3, 2], done: false });
        } finally {
            await iterator.return?.();
            await tuple.dispose();
        }
        expect(a.subscriberCount).toBe(0);
        expect(b.subscriberCount).toBe(0);
    });

    it('does not retain subscriptions when disposed before consumption', async () => {
        const a = atom(1);
        const b = atom(2);
        const tuple = pipe([a, b]);
        await tuple.dispose();
        expect(a.subscriberCount).toBe(0);
        expect(b.subscriberCount).toBe(0);
        await a.dispose();
        await b.dispose();
    });

    it('rolls back tuple subscriptions when a later input throws during setup', async () => {
        const a = atom(1);
        const bad = {
            type: 'atom',
            value: 2,
            hasValue: true,
            disposed: false,
            dirty: false,
            previous: undefined,
            subscriberCount: 0,
            error: undefined,
            subscribe() { throw new Error('setup-boom'); },
            onError() { return () => {}; },
        };
        const tuple = pipe([a, bad] as any);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            await expectAsync(iterator.next()).toBeRejectedWithError('setup-boom');
            expect(a.subscriberCount).toBe(0);
        } finally {
            await iterator.return?.();
            await tuple.dispose();
            await a.dispose();
        }
    });

    it('treats an explicitly undefined input as initialized', async () => {
        const a = atom<number | undefined>(undefined);
        const b = atom(3);
        const tuple = pipe([a, b]);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            expect(await iterator.next()).toEqual({ value: [undefined, 3], done: false });
        } finally {
            await iterator.return?.();
            await tuple.dispose();
            await a.dispose();
            await b.dispose();
        }
    });

    it('emits the retained tuple and completes when all sources have completed', async () => {
        const a = atom(1);
        const b = flow([2]);
        expect(await collect(b, 2)).toEqual([2]);
        await a.dispose();
        expect(await collect(pipe([a, b]), 2)).toEqual([[1, 2]]);
    });

    it('completes an empty tuple immediately', async () => {
        expect(await pipe([])[Symbol.asyncIterator]().next()).toEqual(DONE);
    });

    it('completes tuples when a source is already disposed without emitting', async () => {
        const completed = atom<number>();
        await completed.dispose();
        const other = atom(2);
        const tuple = pipe([completed, other]);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            expect(await iterator.next()).toEqual(DONE);
        } finally {
            await iterator.return?.();
            await tuple.dispose();
            await other.dispose();
        }
    });

    it('does not emit the sentinel when a tuple source reverts to pending', async () => {
        const gate = atom(false);
        const pendingSource = atom<number>();
        const conditional = derived(() => gate.value ? pendingSource.value : 10);
        const other = atom(1);
        const tuple = pipe([conditional, other]);
        const iterator = tuple[Symbol.asyncIterator]();
        try {
            expect(await iterator.next()).toEqual({ value: [10, 1], done: false });
            gate.next(true);
            const pull = iterator.next();
            other.next(2);
            await Promise.resolve();
            pendingSource.next(5);
            expect(await pull).toEqual({ value: [5, 2], done: false });
        } finally {
            await iterator.return?.();
            await tuple.dispose();
            conditional.dispose();
            gate.dispose();
            pendingSource.dispose();
            other.dispose();
        }
    });

    it('rejects pending tuple pulls when a source fails', async () => {
        const a = atom<number>();
        const b = atom(10);
        let input!: AsyncIterator<number[]>;
        const capture = createOperator<number[], number[]>('capture', source => {
            input = source;
            // Activate the pipeline without consuming the captured iterator.
            // The test drives that iterator directly.
            return { next: () => new Promise<IteratorResult<number[]>>(() => {}) };
        });
        const tuple = pipe([a, b], capture);
        const stop = tuple.subscribe();
        try {
            const pull = input.next();
            a.fail(new Error('fail-a'));
            await expectAsync(pull).toBeRejectedWithError('fail-a');
            await expectAsync(input.next()).toBeRejectedWithError('fail-a');
        } finally {
            await input.return?.();
            await stop();
            await tuple.dispose();
            await a.dispose();
            await b.dispose();
        }
    });

    it('completes pending tuple pulls when a source terminates without a value', async () => {
        const a = atom<number>();
        const b = atom(10);
        let input!: AsyncIterator<number[]>;
        const capture = createOperator<number[], number[]>('capture', source => {
            input = source;
            // Activate the pipeline without consuming the captured iterator.
            // The test drives that iterator directly.
            return { next: () => new Promise<IteratorResult<number[]>>(() => {}) };
        });
        const tuple = pipe([a, b], capture);
        const stop = tuple.subscribe();
        try {
            const pull = input.next();
            await a.dispose();
            expect(await pull).toEqual(DONE);
        } finally {
            await input.return?.();
            await stop();
            await tuple.dispose();
            await b.dispose();
        }
    });

    it('closes the upstream iterator when an operator cannot be installed', async () => {
        let returned = false;
        const source: AsyncIterable<number> = {
            [Symbol.asyncIterator]: () => ({
                next: async () => ({ value: 1, done: false }),
                return: async () => {
                    returned = true;
                    return { value: undefined, done: true };
                },
            }),
        };
        const dependency = atom(1);
        const stateful = createOperator<number, number>('stateful', upstream => {
            void dependency.value;
            return upstream;
        });
        try {
            const result = pipe(source, stateful);
            const iterator = result[Symbol.asyncIterator]();
            try {
                await expectAsync(iterator.next()).toBeRejectedWithError(/stateful/i);
            } finally {
                await iterator.return?.();
                await result.dispose();
            }
            expect(returned).toBeTrue();
        } finally {
            dependency.dispose();
        }
    });
});
