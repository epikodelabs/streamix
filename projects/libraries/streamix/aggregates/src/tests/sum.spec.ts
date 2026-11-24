import { atom, from, pipe, type Writable } from '@epikodelabs/streamix';
import { sum } from '@epikodelabs/streamix/aggregates';
const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
    const values: T[] = [];
    for await (const value of source) values.push(value);
    return values;
};
describe('sum', () => {
    let subject: Writable<number>;
    let source: Writable<number>;
    beforeEach(() => {
        subject = atom<number>();
        source = subject;
    });
    it('should emit the sum of emitted values', async () => {
        const completion = collect(pipe(source, sum()));
        subject.next(2);
        subject.next(3);
        subject.next(5);
        subject.dispose();
        expect(await completion).toEqual([10]);
    });
    it('should respect asynchronous selectors', async () => {
        const completion = collect(pipe(source, sum(async (value, index) => value + index)));
        subject.next(1);
        subject.next(2);
        subject.next(3);
        subject.dispose();
        expect(await completion).toEqual([9]);
    });
    it('rejects non-number source values instead of concatenating them', async () => {
        await expectAsync(collect(pipe(from(['1'] as any), sum()))).toBeRejectedWithError(
            /sum\(\) expected a number at index 0, received string/,
        );
    });
    it('rejects non-number selector outputs', async () => {
        await expectAsync(collect(pipe(from([1]), sum(() => 'nope' as any)))).toBeRejectedWithError(
            /sum\(\) expected a number at index 0, received string/,
        );
    });
    it('propagates NaN regardless of input order', async () => {
        expect(await collect(pipe(from([1, NaN, 2]), sum()))).toEqual([NaN]);
        expect(await collect(pipe(from([NaN, 1]), sum()))).toEqual([NaN]);
    });
    it('should emit 0 if no values were emitted', async () => {
        const completion = collect(pipe(source, sum()));
        subject.dispose();
        expect(await completion).toEqual([0]);
    });
});
