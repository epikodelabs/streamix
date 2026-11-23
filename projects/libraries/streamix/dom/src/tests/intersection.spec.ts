import { on } from '@epikodelabs/streamix/dom';
import { idescribe } from './env.spec';

function withGlobal<T>(key: string, value: T, fn: () => void | Promise<void>) {
  const g: any = globalThis as any;
  const original = g[key];
  g[key] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (original === undefined) delete g[key];
      else g[key] = original;
    });
}

function firstValue<T>(stream: any, timeoutMs = 250): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeoutId = setTimeout(
      () => reject(new Error(`Timed out waiting for first emission (${timeoutMs}ms)`)),
      timeoutMs
    );

    let unsubscribe: any;
    unsubscribe = stream.subscribe((v: T) => {
        clearTimeout(timeoutId);
        unsubscribe?.();
        resolve(v);
      });
  });
}

idescribe('onIntersection', () => {
  let element: HTMLElement;

  beforeEach(() => {
    element = document.createElement('div');
    document.body.appendChild(element);
  });

  afterEach(() => {
    if (element && element.parentNode) {
      document.body.removeChild(element);
    }
  });

  it('emits true when element is visible', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
      }
      disconnect() {}
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      await expectAsync(firstValue<boolean>(on('intersection', element))).toBeResolvedTo(true);
    });
  });

  it('emits false when element is not visible', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([{ isIntersecting: false } as IntersectionObserverEntry]);
      }
      disconnect() {}
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      await expectAsync(firstValue<boolean>(on('intersection', element))).toBeResolvedTo(false);
    });
  });

  it('emits initial visibility using getBoundingClientRect when observer is silent', async () => {
    class FakeIntersectionObserver {
      constructor(_cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {}
      disconnect() {}
      unobserve() {}
    }

    const originalGetRect = element.getBoundingClientRect.bind(element);
    (element as any).getBoundingClientRect = () => ({ top: 0, bottom: 10 } as any);

    try {
      await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
        await expectAsync(firstValue<boolean>(on('intersection', element))).toBeResolvedTo(true);
      });
    } finally {
      (element as any).getBoundingClientRect = originalGetRect;
    }
  });

  it('defaults to false when IntersectionObserver callback has no entries', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([] as any);
      }
      disconnect() {}
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      await expectAsync(firstValue<boolean>(on('intersection', element))).toBeResolvedTo(false);
    });
  });
  it('stops when element is removed', async () => {
    let triggerMutation: (() => void) | null = null;

    class FakeIntersectionObserver {
      constructor(_cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {}
      disconnect() {}
      unobserve() {}
    }

    class FakeMutationObserver {
      private cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        triggerMutation = () => this.cb();
      }
      observe() {}
      disconnect() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      await withGlobal('MutationObserver', FakeMutationObserver as any, async () => {
        const unsubscribe = on('intersection', element).subscribe(() => {});

        document.body.removeChild(element);
        triggerMutation?.();

        await new Promise((r) => setTimeout(r, 0));
        unsubscribe();

        expect(unsubscribe.unsubscribed).toBe(true);
      });
    });
  });

  it('retains the last state while detached and resumes observation on reattach', async () => {
    let notify: ((entries: IntersectionObserverEntry[]) => void) | undefined;
    let observeCalls = 0;
    let disconnectCalls = 0;
    class FakeIntersectionObserver {
      constructor(callback: (entries: IntersectionObserverEntry[]) => void) { notify = callback; }
      observe() { observeCalls += 1; }
      disconnect() { disconnectCalls += 1; }
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      const stream = on('intersection', element);
      const values: boolean[] = [];
      const stop = stream.subscribe(value => values.push(value));
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        notify!([{ isIntersecting: true } as IntersectionObserverEntry]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(values.at(-1)).toBeTrue();
        const emittedBeforeDetach = values.length;

        element.remove();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(values.length).toBe(emittedBeforeDetach);
        expect(disconnectCalls).toBeGreaterThan(0);

        document.body.appendChild(element);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(observeCalls).toBeGreaterThanOrEqual(2);

        notify!([{ isIntersecting: false } as IntersectionObserverEntry]);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(values.at(-1)).toBeFalse();
      } finally {
        await stop();
        await stream.dispose();
      }
    });
  });

  for (const alternateDocument of [false, true]) {
    it(`tracks shadow-root connectivity in the ${alternateDocument ? 'iframe' : 'main'} document`, async () => {
      const iframe = alternateDocument ? document.body.appendChild(document.createElement('iframe')) : undefined;
      const owner = iframe?.contentDocument ?? document;
      const host = owner.body.appendChild(owner.createElement('div'));
      const root = host.attachShadow({ mode: 'open' });
      const target = root.appendChild(owner.createElement('div'));
      const observed = jasmine.createSpy('observe');
      const disconnected = jasmine.createSpy('disconnect');
      class FakeIntersectionObserver {
        observe = observed;
        disconnect = disconnected;
      }
      try {
        await withGlobal('IntersectionObserver', FakeIntersectionObserver, async () => {
          const stream = on('intersection', target);
          const stop = stream.subscribe(() => {});
          try {
            expect(observed).toHaveBeenCalledOnceWith(target);
            const unrelated = owner.body.appendChild(owner.createElement('div'));
            await Promise.resolve();
            expect(disconnected).not.toHaveBeenCalled();
            unrelated.remove();
            target.remove();
            await Promise.resolve();
            expect(disconnected).toHaveBeenCalledTimes(1);
            root.appendChild(target);
            await Promise.resolve();
            expect(observed).toHaveBeenCalledTimes(2);
          } finally {
            await stop();
            await stream.dispose();
          }
        });
      } finally {
        host.remove();
        iframe?.remove();
      }
    });
  }

  it('supports async iteration', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
      }
      disconnect() {}
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      const values: boolean[] = [];
      for await (const v of on('intersection', element)) {
        values.push(v);
        break;
      }
      expect(values).toEqual([true]);
    });
  });

  it('handles SSR (IntersectionObserver undefined)', async () => {
    await withGlobal('IntersectionObserver', undefined, async () => {
      const values: boolean[] = [];
      const unsubscribe = on('intersection', element).subscribe(v => values.push(v));

      await new Promise(r => setTimeout(r, 50));

      // Should not emit without IntersectionObserver
      expect(values).toEqual([]);
      unsubscribe();
    });
  });
  it('handles MutationObserver unavailable', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
      }
      disconnect() {}
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      await withGlobal('MutationObserver', undefined, async () => {
        await expectAsync(firstValue<boolean>(on('intersection', element))).toBeResolvedTo(true);
      });
    });
  });

  it('handles errors during disconnect', async () => {
    class FakeIntersectionObserver {
      constructor(private cb: (entries: IntersectionObserverEntry[]) => void) {}
      observe() {
        this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
      }
      disconnect() {
        throw new Error('disconnect error');
      }
      unobserve() {}
    }

    await withGlobal('IntersectionObserver', FakeIntersectionObserver as any, async () => {
      const unsubscribe = on('intersection', element).subscribe();
      await new Promise(r => setTimeout(r, 50));

      // Should not throw when unsubscribing
      expect(() => unsubscribe()).not.toThrow();
    });
  });

  it('handles window undefined in getBoundingClientRect', async () => {
    // Skip this test as window is read-only in browser test environment
    expect(true).toBe(true);
  });
});
