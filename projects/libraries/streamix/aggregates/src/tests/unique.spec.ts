import { atom, from, pipe, type Writable } from '@epikodelabs/streamix';
import { unique } from '@epikodelabs/streamix/aggregates';
describe('unique', () => {
    it('passes the zero-based source index to async key selectors', async () => {
        const result = [];
        const indices: number[] = [];
        for await (const value of pipe(from([10, 20, 30]), unique(async (value, index) => {
            indices.push(index);
            return (value + index) % 2;
        }))) result.push(value);
        expect(indices).toEqual([0, 1, 2]);
        expect(result).toEqual([10, 20]);
    });
    let subject: Writable<any>;
    let source: Writable<any>;
    beforeEach(() => {
        subject = atom<any>();
        source = subject;
    });
    it('should emit only unique values', async () => {
        const uniqueResult = pipe(source, unique());
        const results: any[] = [];
        void (async () => {
            for await (const value of uniqueResult) {
                results.push(value);
            }
        })();
        subject.next(1);
        subject.next(2);
        subject.next(2); // Duplicate, should not emit
        subject.next(3);
        subject.next(1); // Duplicate, should not emit
        subject.dispose();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(results).toEqual([1, 2, 3]);
    });
    it('should emit unique values based on the keySelector', async () => {
        const uniqueResult = pipe(source, unique(value => value.key));
        const results: any[] = [];
        void (async () => {
            for await (const value of uniqueResult) {
                results.push(value);
            }
        })();
        subject.next({ key: 1, value: 'a' });
        subject.next({ key: 2, value: 'b' });
        subject.next({ key: 1, value: 'c' }); // Same key, should not emit
        subject.next({ key: 3, value: 'd' });
        subject.dispose();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(results).toEqual([
            { key: 1, value: 'a' },
            { key: 2, value: 'b' },
            { key: 3, value: 'd' },
        ]);
    });
    it('should emit all values when no key selector is provided', async () => {
        const uniqueResult = pipe(source, unique());
        const results: any[] = [];
        void (async () => {
            for await (const value of uniqueResult) {
                results.push(value);
            }
        })();
        subject.next({ value: 'a' });
        subject.next({ value: 'a' }); // Duplicate, should not emit
        subject.next({ value: 'b' });
        subject.next({ value: 'c' });
        subject.dispose();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(results).toEqual([
            { value: 'a' },
            { value: 'a' },
            { value: 'b' },
            { value: 'c' },
        ]);
    });
    it('should handle an empty stream gracefully', async () => {
        const uniqueResult = pipe(source, unique());
        const results: any[] = [];
        void (async () => {
            for await (const value of uniqueResult) {
                results.push(value);
            }
        })();
        subject.dispose();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(results).toEqual([]); // No values emitted
    });
    it('should propagate errors from the source stream', async () => {
        const uniqueResult = pipe(source, unique());
        let error: any = null;
        void (async () => {
            try {
                for await (const _ of uniqueResult) {
                    void _;
                }
            }
            catch (err) {
                error = err;
            }
        })();
        subject.fail(new Error('Test Error'));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(error).toEqual(new Error('Test Error'));
    });
    it('should handle complex objects correctly', async () => {
        const uniqueResult = pipe(source, unique(value => value.id));
        const results: any[] = [];
        void (async () => {
            for await (const value of uniqueResult) {
                results.push(value);
            }
        })();
        subject.next({ id: 1, name: 'John' });
        subject.next({ id: 2, name: 'Jane' });
        subject.next({ id: 1, name: 'John' }); // Duplicate, should not emit
        subject.next({ id: 3, name: 'Jake' });
        subject.dispose();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(results).toEqual([
            { id: 1, name: 'John' },
            { id: 2, name: 'Jane' },
            { id: 3, name: 'Jake' },
        ]);
    });
});
