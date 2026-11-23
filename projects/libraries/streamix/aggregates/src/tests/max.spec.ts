import { atom, from, pipe, type Writable } from '@epikodelabs/streamix';
import { max } from '@epikodelabs/streamix/aggregates';
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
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
        const maxResult = pipe(source, max());
        const results: number[] = [];
        void (async () => {
            for await (const value of maxResult) {
                results.push(value);
            }
        })();
        subject.next(1);
        subject.next(3); // Largest value
        subject.next(2);
        subject.dispose();
        await settle();
        expect(results).toEqual([3]);
    });
    it('keeps NaN as the maximum regardless of input order', async () => {
        expect(await collect(pipe(from([1, NaN, 2]), max()))).toEqual([NaN]);
        expect(await collect(pipe(from([NaN, 1]), max()))).toEqual([NaN]);
    });
    it('completes without emitting for an empty source', async () => {
        expect(await collect(pipe(from<number>([]), max()))).toEqual([]);
    });
    it('should propagate errors from the source stream', async () => {
        const maxResult = pipe(source, max());
        let error: any = null;
        void (async () => {
            try {
                for await (const _ of maxResult) {
                    void _;
                }
            }
            catch (err) {
                error = err;
            }
        })();
        subject.fail(new Error('Test Error'));
        await settle();
        expect(error).toEqual(new Error('Test Error'));
    });
});
