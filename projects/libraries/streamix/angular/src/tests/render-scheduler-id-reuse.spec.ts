import {
  RendererScheduler,
  type RenderScheduler,
} from '../lib';

idescribe('RendererScheduler id reuse', () => {
  it('reports a recycled binding failure to the binding that actually ran', () => {
    const renderer = new RendererScheduler({ schedule: () => () => {} });
    const error = new Error('first binding failed');
    const firstSink = jasmine.createSpy('first sink');
    const replacementSink = jasmine.createSpy('replacement sink');
    const replacementFlush = jasmine.createSpy('replacement flush');
    const first = renderer.register(() => {
      first.destroy();
      const replacement = renderer.register(replacementFlush, replacementSink);
      expect(replacement.id).toBe(first.id);
      replacement.markDirty();
      throw error;
    }, firstSink);

    first.markDirty();
    renderer.flushNow();

    expect(firstSink).toHaveBeenCalledOnceWith(error);
    expect(replacementSink).not.toHaveBeenCalled();
    expect(replacementFlush).toHaveBeenCalledTimes(1);
  });

  it('does not flush stale queued work into a reused slot', () => {
    let callback: (() => void) | undefined;

    const scheduler: RenderScheduler = {
      schedule(next) {
        callback = next;
        return () => {};
      },
    };

    const renderer = new RendererScheduler(scheduler);
    let firstFlushes = 0;
    let secondFlushes = 0;

    const first = renderer.register(() => {
      firstFlushes += 1;
    });

    first.markDirty();
    first.destroy();

    const second = renderer.register(() => {
      secondFlushes += 1;
    });

    expect(second.id).toBe(first.id);

    callback?.();

    expect(firstFlushes).toBe(0);
    expect(secondFlushes).toBe(0);

    second.markDirty();
    renderer.flushNow();

    expect(secondFlushes).toBe(1);
  });
});
import { idescribe } from '../../../src/tests/env.spec';
