import {
  animationFrameRenderScheduler,
  RendererScheduler,
  type CancelRender,
  type RenderScheduler,
} from '../lib/render-scheduler';

class ManualFrameScheduler implements RenderScheduler {
  callback?: () => void;

  schedule(callback: () => void): CancelRender {
    this.callback = callback;

    return () => {
      if (this.callback === callback) {
        this.callback = undefined;
      }
    };
  }

  flush(): void {
    const callback = this.callback;
    this.callback = undefined;
    callback?.();
  }
}

describe('RendererScheduler flush failure', () => {
  it('reports a throwing binding to its sink and keeps later bindings running', () => {
    const frame = new ManualFrameScheduler();
    const failure = new Error('flush failed');
    const sink = jasmine.createSpy('error sink');
    const other = jasmine.createSpy('other');
    const scheduler = new RendererScheduler(frame);
    const broken = scheduler.register(() => { throw failure; }, sink);
    const healthy = scheduler.register(other);

    broken.markDirty();
    healthy.markDirty();
    frame.flush();

    expect(sink).toHaveBeenCalledOnceWith(failure);
    expect(other).toHaveBeenCalledTimes(1);
    expect(scheduler.pendingCount).toBe(0);
  });
});

describe('RendererScheduler delegate failure', () => {
  it('retries the same dirty binding without duplicating its queue entry', () => {
    const frame = new ManualFrameScheduler();
    const failure = new Error('transient scheduling failure');
    let attempts = 0;
    const scheduler = new RendererScheduler({
      schedule(callback) {
        if (++attempts === 1) throw failure;
        return frame.schedule(callback);
      },
    });
    const flush = jasmine.createSpy('flush');
    const binding = scheduler.register(flush);
    expect(() => binding.markDirty()).toThrow(failure);
    expect(scheduler.pendingCount).toBe(1);
    expect(frame.callback).toBeUndefined();

    binding.markDirty();
    binding.markDirty();
    expect(attempts).toBe(2);
    expect(scheduler.pendingCount).toBe(1);
    frame.flush();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(scheduler.pendingCount).toBe(0);

    binding.markDirty();
    frame.flush();
    expect(attempts).toBe(3);
    expect(flush).toHaveBeenCalledTimes(2);
    binding.destroy();
  });

  it('retries scheduling and drains both dirty bindings after a transient failure', () => {
    const frame = new ManualFrameScheduler();
    let attempts = 0;
    const scheduler = new RendererScheduler({
      schedule(callback) {
        if (++attempts === 1) throw new Error('transient scheduling failure');
        return frame.schedule(callback);
      },
    });
    const first = jasmine.createSpy('first');
    const second = jasmine.createSpy('second');
    const a = scheduler.register(first);
    const b = scheduler.register(second);
    expect(() => a.markDirty()).toThrowError('transient scheduling failure');
    b.markDirty();
    frame.flush();
    expect(attempts).toBe(2);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(scheduler.pendingCount).toBe(0);
  });
});

idescribe('RendererScheduler', () => {
  it('falls back when requestAnimationFrame is paused', () => {
    jasmine.clock().install();
    const request = spyOn(window, 'requestAnimationFrame').and.returnValue(1);
    const cancel = spyOn(window, 'cancelAnimationFrame');
    const callback = jasmine.createSpy('callback');

    try {
      animationFrameRenderScheduler.schedule(callback);
      jasmine.clock().tick(100);

      expect(request).toHaveBeenCalled();
      expect(callback).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(1);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('uses one scheduled frame for many dirty bindings', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const calls: number[] = [];

    const a = scheduler.register(() => calls.push(1));
    const b = scheduler.register(() => calls.push(2));

    a.markDirty();
    a.markDirty();
    b.markDirty();

    expect(scheduler.pendingCount).toBe(2);

    frame.flush();

    expect(calls).toEqual([1, 2]);
  });

  it('reuses binding ids after destruction', () => {
    const scheduler = new RendererScheduler(new ManualFrameScheduler());

    const first = scheduler.register(() => {});
    const id = first.id;
    first.destroy();

    const second = scheduler.register(() => {});

    expect(second.id).toBe(id);
  });

  it('isolates a throwing callback and still flushes other bindings', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    spyOn(console, 'error');

    const calls: string[] = [];
    const a = scheduler.register(() => {
      calls.push('a');
      throw new Error('boom');
    });
    const b = scheduler.register(() => calls.push('b'));

    a.markDirty();
    b.markDirty();

    expect(() => frame.flush()).not.toThrow();

    expect(calls).toEqual(['a', 'b']);
    expect(console.error).toHaveBeenCalledTimes(1);

    // The failed binding is deliberately not retried on the next frame.
    expect(frame.callback).toBeUndefined();
  });
});
import { idescribe } from '../../../src/tests/env.spec';
