import { atom, createOperator, DONE, filter, from, iterate, map, pipe, type AtomValue } from '@epikodelabs/streamix';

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

        const pending = collect(combined, 3);

        name.next('Bob');
        age.next(31);
        active.next(false);

        const results = await pending;
        expect(results).toEqual([
            ['Bob', 30, true],
            ['Bob', 31, true],
            ['Bob', 31, false],
        ]);
    });

    it('rejects pending tuple pulls when a source fails', async () => {
        const a = atom<number>();
        const b = atom(10);
        let input!: AsyncIterator<number[]>;
        const capture = createOperator<number[], number[]>('capture', source => {
            input = source;
            return { next: () => source.next() };
        });
        const tuple = pipe([a, b], capture);
        try {
            const pull = input.next();
            a.fail(new Error('fail-a'));
            await expectAsync(pull).toBeRejectedWithError('fail-a');
            await expectAsync(input.next()).toBeRejectedWithError('fail-a');
        } finally {
            await input.return?.();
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
            return { next: () => source.next() };
        });
        const tuple = pipe([a, b], capture);
        try {
            const pull = input.next();
            await a.dispose();
            expect(await pull).toEqual(DONE);
        } finally {
            await input.return?.();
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
            expect(() => pipe(source, stateful)).toThrowError(/stateful/i);
            expect(returned).toBeTrue();
        } finally {
            dependency.dispose();
        }
    });
});
