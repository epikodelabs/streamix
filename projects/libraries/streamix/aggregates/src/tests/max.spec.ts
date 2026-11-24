import { atom, from, pipe, type Writable } from '@epikodelabs/streamix';
import { max } from '@epikodelabs/streamix/aggregates';
const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
    const values: T[] = [];
    for await (const value of source) values.push(value);
    return values;
};
describe('max', () => {
    let subject: Writable<number>;
    let source: Writable<number>;
    beforeEach(() => {
        subject = atom<number>();
        source = subject;
    });
    it('should emit the largest value', async () => {
        const completion = collect(pipe(source, max()));
        subject.next(1);
        subject.next(3); // Largest value
        subject.next(2);
        subject.dispose();
        expect(await completion).toEqual([3]);
    });
    it('keeps NaN as the maximum regardless of input order', async () => {
        expect(await collect(pipe(from([1, NaN, 2]), max()))).toEqual([NaN]);
        expect(await collect(pipe(from([NaN, 1]), max()))).toEqual([NaN]);
    });
    it('completes without emitting for an empty source', async () => {
        expect(await collect(pipe(from<number>([]), max()))).toEqual([]);
    });
    it('should propagate errors from the source stream', async () => {
        const error = new Error('Test Error');
        const completion = collect(pipe(source, max()));
        subject.fail(error);
        await expectAsync(completion).toBeRejectedWith(error);
    });
});
