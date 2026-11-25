import type { Readable } from '@epikodelabs/streamix';
import { on } from '@epikodelabs/streamix/dom';
import { idescribe } from './env.spec';

idescribe('onMediaQuery', () => {
  let mqlMap: Record<string, any> = {};

  beforeEach(() => {
    mqlMap = {};

    // Mock window.matchMedia
    (window as any).matchMedia = jasmine.createSpy('matchMedia').and.callFake((query: string) => {
      if (!mqlMap[query]) {
        const listeners: ((event: MediaQueryListEvent) => void)[] = [];
        mqlMap[query] = {
          matches: false,
          media: query,
          addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => listeners.push(cb),
          removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
            const index = listeners.indexOf(cb);
            if (index >= 0) listeners.splice(index, 1);
          },
          // Helper to manually dispatch events
          dispatchEvent: (matches: boolean) => {
            mqlMap[query].matches = matches;
            listeners.forEach(cb => cb({ matches } as MediaQueryListEvent));
          },
          listeners,
        };
      }
      return mqlMap[query];
    });
  });

  it('should emit initial value immediately', async () => {
    const stream: Readable<boolean> = on('mediaQuery', '(min-width: 600px)');
    const callback = jasmine.createSpy('callback');

    stream.subscribe(callback);

    // Wait for async emission
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(callback).toHaveBeenCalledWith(false, false);
  });

  it('should call callback on media query change', async () => {
    const query = '(min-width: 600px)';
    const stream: Readable<boolean> = on('mediaQuery', query);
    const callback = jasmine.createSpy('callback');
    stream.subscribe(callback);

    // Wait for initial emission
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith(false, false);

    const mql = mqlMap[query];

    // Dispatch change event
    mql.dispatchEvent(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith(true, false);

    mql.dispatchEvent(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith(false, true);

    expect(callback).toHaveBeenCalledTimes(3); // initial + 2 changes
  });

  it('should clean up listener on unsubscribe', async () => {
    const query = '(min-width: 600px)';
    const stream: Readable<boolean> = on('mediaQuery', query);
    const callback = jasmine.createSpy('callback');

    const unsubscribe = stream.subscribe(callback);
    
    // Wait for initial emission
    await new Promise(resolve => setTimeout(resolve, 0));
    
    const mql = mqlMap[query];
    expect(mql.listeners.length).toBe(1);

    unsubscribe();
    
    // Wait for cleanup
    await new Promise(resolve => setTimeout(resolve, 0));
    
    expect(mql.listeners.length).toBe(0);
  });

  it('should warn if matchMedia is not supported', () => {
    (window as any).matchMedia = undefined;
    spyOn(console, 'warn');

    const stream: Readable<boolean> = on('mediaQuery', '(min-width: 600px)');
    expect(console.warn).not.toHaveBeenCalled();

    const callback = jasmine.createSpy('callback');
    stream.subscribe(callback);

    expect(console.warn).toHaveBeenCalledWith('matchMedia is not supported in this environment');
    expect(callback).not.toHaveBeenCalled();
  });

  it('looks up matchMedia when a subscriber connects', async () => {
    const matchMedia = window.matchMedia;
    (window as any).matchMedia = undefined;
    const stream = on('mediaQuery', '(min-width: 600px)');
    window.matchMedia = matchMedia;

    const values: boolean[] = [];
    const unsubscribe = stream.subscribe(value => values.push(value));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(values).toEqual([false]);
    unsubscribe();
  });

  it('supports async iteration', async () => {
    const query = '(min-width: 1234px)';

    const listeners: ((event: MediaQueryListEvent) => void)[] = [];
    (window as any).matchMedia = jasmine.createSpy('matchMedia').and.callFake((_q: string) => {
      return {
        matches: false,
        addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => listeners.push(cb),
        removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      };
    });

    const iter$ = (async () => {
      const values: boolean[] = [];
      for await (const v of on('mediaQuery', query)) {
        values.push(v);
        if (values.length === 2) break;
      }
      return values;
    })();

    await new Promise(resolve => setTimeout(resolve, 0));

    listeners.forEach(cb => cb({ matches: true } as MediaQueryListEvent));

    expect(await iter$).toEqual([false, true]);
  });
  it('should fall back to addListener/removeListener when addEventListener is not available', async () => {
    const query = '(min-width: 900px)';
    const listeners: ((event: MediaQueryListEvent) => void)[] = [];

    (window as any).matchMedia = jasmine.createSpy('matchMedia').and.callFake((_q: string) => {
      return {
        matches: false,
        addEventListener: undefined,
        removeEventListener: undefined,
        addListener: (cb: (e: MediaQueryListEvent) => void) => listeners.push(cb),
        removeListener: (cb: (e: MediaQueryListEvent) => void) => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      };
    });

    const stream: Readable<boolean> = on('mediaQuery', query);
    const callback = jasmine.createSpy('callback');
    const unsubscribe = stream.subscribe(callback);

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listeners.length).toBe(1);

    listeners.forEach(cb => cb({ matches: true } as MediaQueryListEvent));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(callback).toHaveBeenCalledWith(true, false);

    unsubscribe();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listeners.length).toBe(0);
  });

  it('should keep a single listener until the last subscriber unsubscribes', async () => {
    const query = '(min-width: 1000px)';
    const listeners: ((event: MediaQueryListEvent) => void)[] = [];

    (window as any).matchMedia = jasmine.createSpy('matchMedia').and.callFake((_q: string) => {
      return {
        matches: false,
        addEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => listeners.push(cb),
        removeEventListener: (_: string, cb: (e: MediaQueryListEvent) => void) => {
          const idx = listeners.indexOf(cb);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      };
    });

    const stream: Readable<boolean> = on('mediaQuery', query);
    const cb1 = jasmine.createSpy('cb1');
    const cb2 = jasmine.createSpy('cb2');

    const s1 = stream.subscribe(cb1);
    const s2 = stream.subscribe(cb2);

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listeners.length).toBe(1);

    s1();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listeners.length).toBe(1);

    s2();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listeners.length).toBe(0);
  });

  it('does not start when already active', async () => {
    const query = '(min-width: 800px)';
    const stream = on('mediaQuery', query);

    const sub1 = stream.subscribe();
    const sub2 = stream.subscribe();
    await new Promise(resolve => setTimeout(resolve, 0));

    // Should only add listener once
    expect(mqlMap[query].listeners.length).toBe(1);

    sub1();
    sub2();
  });

  it('does not stop when not active', async () => {
    const query = '(min-width: 600px)';
    const stream = on('mediaQuery', query);
    
    // Try to unsubscribe without subscribing
    const unsubscribe = stream.subscribe();
    await new Promise(resolve => setTimeout(resolve, 0));
    
    unsubscribe();
    await new Promise(resolve => setTimeout(resolve, 0));
    
    // Calling unsubscribe again should be safe
    expect(() => unsubscribe()).not.toThrow();
  });
});
