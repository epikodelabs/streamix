import { atom, from, pipe, type Writable } from '@epikodelabs/streamix';
import { min } from '@epikodelabs/streamix/aggregates';
const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
    const values: T[] = [];
    for await (const value of source) values.push(value);
    return values;
};
describe('min', () => {
    let subject: Writable<number>;
    let source: Writable<number>;
    beforeEach(() => {
        subject = atom<number>();
        source = subject;
    });
    it('should emit the smallest value', async () => {
        const completion = collect(pipe(source, min()));
        subject.next(3);
        subject.next(1); // Smallest value
        subject.next(2);
        subject.dispose();
        expect(await completion).toEqual([1]);
    });
    it('keeps NaN as the minimum regardless of input order', async () => {
        expect(await collect(pipe(from([1, NaN, 2]), min()))).toEqual([NaN]);
        expect(await collect(pipe(from([NaN, 1]), min()))).toEqual([NaN]);
    });
    it('completes without emitting for an empty source', async () => {
        expect(await collect(pipe(from<number>([]), min()))).toEqual([]);
    });
    it('should propagate errors from the source stream', async () => {
        const error = new Error('Test Error');
        const completion = collect(pipe(source, min()));
        subject.fail(error);
        await expectAsync(completion).toBeRejectedWith(error);
    });
});
