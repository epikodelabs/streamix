import { atom, from, pipe } from '@epikodelabs/streamix';
import { average } from '@epikodelabs/streamix/aggregates';
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
    const values: T[] = [];
    for await (const value of source) values.push(value);
    return values;
};
describe('average', () => {
    let subject: ReturnType<typeof atom>;
    let source: ReturnType<typeof atom>;
    beforeEach(() => {
        subject = atom<number>();
        source = subject;
    });
    it('should emit the arithmetic mean of all values', async () => {
        const averageResult = pipe(source, average());
        const results: number[] = [];
        void (async () => {
            for await (const value of averageResult) {
                results.push(value);
            }
        })();
        subject.next(1);
        subject.next(5);
        subject.next(4);
        subject.dispose();
        await settle();
        expect(results).toEqual([10 / 3]);
    });
    it('should use the provided selector and await promises', async () => {
        const subject = atom<{ score: number }>();
        const results = collect(pipe(subject, average(async value => value.score * 2)));
        subject.next({ score: 1 });
        subject.next({ score: 3 });
        subject.dispose();
        expect(await results).toEqual([4]);
    });
    it('rejects non-number source values instead of concatenating them', async () => {
        await expectAsync(collect(pipe(from(['1'] as any), average()))).toBeRejectedWithError(
            /average\(\) expected a number at index 0, received string/,
        );
    });
    it('identifies array inputs in numeric errors', async () => {
        await expectAsync(collect(pipe(from([[1, 2]]), average()))).toBeRejectedWithError(
            /average\(\) expected a number at index 0, received array/,
        );
    });
    it('rejects non-number selector outputs', async () => {
        await expectAsync(collect(pipe(from([1]), average(() => 'nope' as any)))).toBeRejectedWithError(
            /average\(\) expected a number at index 0, received string/,
        );
    });
    it('propagates NaN regardless of input order', async () => {
        expect(await collect(pipe(from([1, NaN, 2]), average()))).toEqual([NaN]);
        expect(await collect(pipe(from([NaN, 1]), average()))).toEqual([NaN]);
    });
    it('should emit 0 when the source stream is empty', async () => {
        const averageResult = pipe(source, average());
        const results: number[] = [];
        void (async () => {
            for await (const value of averageResult) {
                results.push(value);
            }
        })();
        subject.dispose();
        await settle();
        expect(results).toEqual([0]);
    });
});
