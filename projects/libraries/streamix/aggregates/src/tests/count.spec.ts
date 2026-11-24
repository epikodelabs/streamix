import { atom, pipe } from '@epikodelabs/streamix';
import { count } from '@epikodelabs/streamix/aggregates';
describe('count', () => {
    let subject: ReturnType<typeof atom>;
    let source: ReturnType<typeof atom>;
    beforeEach(() => {
        subject = atom<number>();
        source = subject;
    });
    it('should emit the count of values', async () => {
        const countResult = pipe(source, count());
        const results: number[] = [];
        const completion = (async () => {
            for await (const value of countResult) {
                results.push(value);
            }
        })();
        subject.next(1);
        subject.next(2);
        subject.next(3);
        subject.dispose();
        await completion;
        expect(results).toEqual([3]);
    });
    it('should emit 0 for an empty stream', async () => {
        const countResult = pipe(source, count());
        const results: number[] = [];
        const completion = (async () => {
            for await (const value of countResult) {
                results.push(value);
            }
        })();
        subject.dispose();
        await completion;
        expect(results).toEqual([0]);
    });
    it('should propagate errors from the source stream', async () => {
        const error = new Error('Test Error');
        const countResult = pipe(source, count());
        const completion = (async () => {
            for await (const value of countResult) void value;
        })();
        subject.fail(error);
        await expectAsync(completion).toBeRejectedWith(error);
    });
});
