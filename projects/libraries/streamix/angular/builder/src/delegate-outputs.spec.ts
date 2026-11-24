import { setImmediate as nextTurn } from 'node:timers/promises';
import { delegateOutputs } from './delegate-outputs';

describe('Angular delegate output lifecycle', () => {
  it('preserves a delegate error when both cleanup operations fail', async () => {
    const failure = new Error('delegate failed');
    const unsubscribe = jasmine.createSpy('unsubscribe').and.throwError('unsubscribe failed');
    const stop = jasmine.createSpy('stop').and.rejectWith(new Error('stop failed'));
    const outputs = delegateOutputs({
      output: { subscribe(observer) { observer.error(failure); return { unsubscribe }; } },
      stop,
    }, new AbortController().signal);

    await expectAsync(outputs.next()).toBeRejectedWith(failure);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('reports a stop failure when the delegate completes successfully', async () => {
    const failure = new Error('stop failed');
    const outputs = delegateOutputs({
      output: { subscribe(observer) { observer.complete(); return { unsubscribe() {} }; } },
      stop: () => Promise.reject(failure),
    }, new AbortController().signal);

    await expectAsync(outputs.next()).toBeRejectedWith(failure);
  });

  it('wakes on abort, removes its listener, and waits for the target to stop', async () => {
    const controller = new AbortController();
    const add = spyOn(controller.signal, 'addEventListener').and.callThrough();
    const remove = spyOn(controller.signal, 'removeEventListener').and.callThrough();
    const unsubscribe = jasmine.createSpy('unsubscribe');
    const stopping = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const stop = jasmine.createSpy('stop').and.callFake(() => {
      stopping.resolve();
      return stopped.promise;
    });
    const outputs = delegateOutputs<number>({
      output: { subscribe(observer) { observer.next(1); return { unsubscribe }; } },
      stop,
    }, controller.signal);

    expect(await outputs.next()).toEqual({ done: false, value: 1 });
    const completion = jasmine.createSpy('completion');
    const pending = outputs.next().then(completion);
    controller.abort();
    try {
      await stopping.promise;
      await nextTurn();
      expect(remove).toHaveBeenCalledOnceWith('abort', add.calls.mostRecent().args[1]);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(completion).not.toHaveBeenCalled();
    } finally {
      stopped.resolve();
    }
    await pending;
    expect(completion).toHaveBeenCalledOnceWith({ done: true, value: undefined });
  });
});
