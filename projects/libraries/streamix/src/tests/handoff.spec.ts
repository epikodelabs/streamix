import { atom, from, handoff, iterate, pipe } from '@epikodelabs/streamix';
import { collect, sleep as wait } from './helpers/operator';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function controlledSource<T>() {
  let resolveNext!: (result: IteratorResult<T>) => void;
  const source: AsyncIterator<T> = {
    next: () => new Promise(resolve => { resolveNext = resolve; }),
    return: async () => ({ done: true, value: undefined }),
  };
  return {
    source,
    emit: (value: T) => resolveNext({ done: false, value }),
    complete: () => resolveNext({ done: true, value: undefined }),
  };
}

describe('handoff', () => {
  it('rejects a second pending read and keeps delivering subsequent resources', async () => {
    const upstream = controlledSource<number>();
    const output = handoff<number, number>({ prepare: value => value, ready() {}, dispose() {} }).apply(upstream.source);
    const first = output.next();
    await expectAsync(output.next()).toBeRejectedWithError(TypeError, /pending next/);
    upstream.emit(1);
    expect(await first).toEqual({ done: false, value: 1 });
    const second = output.next();
    upstream.emit(2);
    expect(await second).toEqual({ done: false, value: 2 });
    await output.return?.();
  });

  it('delivers the final buffered resource and surfaces a pending disposal error', async () => {
    const upstream = controlledSource<number>();
    const disposal = deferred<void>();
    const disposing = deferred<void>();
    const failure = new Error('previous disposal failed');
    const output = handoff<number, number>({
      prepare: value => value,
      ready() {},
      dispose(resource) {
        if (resource !== 1) return;
        disposing.resolve();
        return disposal.promise;
      },
    }).apply(upstream.source);

    const first = output.next();
    upstream.emit(1);
    expect(await first).toEqual({ done: false, value: 1 });
    upstream.emit(2);
    await disposing.promise;
    upstream.complete();
    await Promise.resolve();
    expect(await output.next()).toEqual({ done: false, value: 2 });
    const next = output.next();
    disposal.reject(failure);
    await expectAsync(next).toBeRejectedWith(failure);
    await output.return!().catch(() => {});
  });

  it('emits each ready resource and disposes the previous one after its successor is ready', async () => {
    const source = atom<number>();
    const events: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: value => { events.push(`prepare ${value}`); return `r${value}`; },
      ready: resource => { events.push(`ready ${resource}`); },
      dispose: resource => { events.push(`dispose ${resource}`); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(10);
    source.set(2);
    await wait(10);
    source.dispose();

    expect(await reader).toEqual(['r1', 'r2']);
    expect(events).toEqual([
      'prepare 1', 'ready r1',
      'prepare 2', 'ready r2', 'dispose r1',
      'dispose r2',
    ]);
  });

  it('keeps the active resource available until its successor is ready', async () => {
    const source = atom<number>();
    const secondReady = deferred<void>();
    const disposed: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: value => `r${value}`,
      ready: resource => resource === 'r2' ? secondReady.promise : undefined,
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(10);
    source.set(2);
    await wait(10);
    expect(disposed).toEqual([]);

    secondReady.resolve();
    await wait(10);
    expect(disposed).toEqual(['r1']);

    source.dispose();
    expect(await reader).toEqual(['r1', 'r2']);
    expect(disposed).toEqual(['r1', 'r2']);
  });

  it('aborts and disposes a provisional resource superseded before it is ready', async () => {
    const source = atom<number>();
    const firstReady = deferred<void>();
    const signals: AbortSignal[] = [];
    const disposed: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: (value, signal) => { signals.push(signal); return `r${value}`; },
      ready: (resource, signal) => {
        signals.push(signal);
        return resource === 'r1' ? firstReady.promise : undefined;
      },
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(10);
    source.set(2);
    await wait(10);
    expect(signals[0].aborted).toBeTrue();

    firstReady.resolve();
    await wait(10);
    source.dispose();

    expect(await reader).toEqual(['r2']);
    expect(disposed).toEqual(['r1', 'r2']);
  });

  it('keeps the active resource live while its replacement is prepared', async () => {
    const source = atom<number>();
    const signals = new Map<string, AbortSignal>();
    const secondReady = deferred<void>();
    const disposed: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: (value, signal) => { signals.set(`r${value}`, signal); return `r${value}`; },
      ready: (resource, signal) => {
        signals.set(`ready ${resource}`, signal);
        return resource === 'r2' ? secondReady.promise : undefined;
      },
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(10);
    source.set(2);
    await wait(10);

    // r1 is on screen while r2 is still being prepared: replacing the
    // provisional signal must not abort the active resource's lifetime.
    expect(signals.get('r1')!.aborted).toBeFalse();
    expect(signals.get('ready r2')!.aborted).toBeFalse();
    expect(disposed).toEqual([]);

    secondReady.resolve();
    await wait(10);
    expect(signals.get('r1')!.aborted).toBeTrue();
    expect(disposed).toEqual(['r1']);

    source.dispose();
    expect(await reader).toEqual(['r1', 'r2']);
  });

  it('coalesces unread resources instead of delivering a disposed one', async () => {
    const { source, emit } = controlledSource<number>();
    const disposed: string[] = [];
    const output = handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }).apply(source);

    emit(1);
    await wait(10);
    emit(2);
    await wait(10);
    emit(3);
    await wait(10);
    expect(disposed).toEqual(['r1', 'r2']);

    expect(await output.next()).toEqual({ done: false, value: 'r3' });
    expect(disposed).toEqual(['r1', 'r2']);

    await output.return?.();
    expect(disposed).toEqual(['r1', 'r2', 'r3']);
  });

  it('keeps an unread final resource alive until it is delivered after completion', async () => {
    const disposed: string[] = [];
    const output = handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }).apply(from([1])[Symbol.asyncIterator]());

    await wait(10);
    expect(disposed).toEqual([]);
    expect(await output.next()).toEqual({ done: false, value: 'r1' });
    expect(disposed).toEqual([]);
    expect(await output.next()).toEqual({ done: true, value: undefined });
    expect(disposed).toEqual(['r1']);
  });

  it('fails the output when the latest preparation fails', async () => {
    const source = atom<number>();
    const output = pipe(source, handoff<number, string>({
      prepare: () => { throw new Error('prepare boom'); },
      ready: () => undefined,
      dispose: () => {},
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await expectAsync(reader).toBeRejectedWithError('prepare boom');
    source.dispose();
  });

  it('ignores a preparation failure from a superseded value', async () => {
    const source = atom<number>();
    const first = deferred<string>();
    const output = pipe(source, handoff<number, string>({
      prepare: value => value === 1 ? first.promise : `r${value}`,
      ready: () => undefined,
      dispose: () => {},
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(10);
    source.set(2);
    await wait(10);
    first.reject(new Error('stale'));
    await wait(10);
    source.dispose();

    expect(await reader).toEqual(['r2']);
  });

  it('disposes a resource that fails readiness and fails the output', async () => {
    const source = atom<number>();
    const disposed: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => { throw new Error('not ready'); },
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await expectAsync(reader).toBeRejectedWithError('not ready');
    expect(disposed).toEqual(['r1']);
    source.dispose();
  });

  it('emits the final replacement before a finite source completes', async () => {
    const finalPrepared = deferred<string>();
    const finalReady = deferred<void>();
    const disposed: string[] = [];
    let completed = false;
    const output = pipe(from([1]), handoff<number, string>({
      prepare: () => finalPrepared.promise,
      ready: () => finalReady.promise,
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output)).then(values => {
      completed = true;
      return values;
    });

    await wait(0);
    expect(completed).toBeFalse();
    finalPrepared.resolve('r1');
    await wait(0);
    expect(completed).toBeFalse();
    finalReady.resolve();
    expect(await reader).toEqual(['r1']);
    expect(disposed).toEqual(['r1']);
  });

  it('stops reads immediately and waits for cleanup of the final preparation', async () => {
    const never = deferred<string>();
    const signals: AbortSignal[] = [];
    const disposed: string[] = [];
    const iterator = handoff<number, string>({
      prepare: (_value, signal) => { signals.push(signal); return never.promise; },
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }).apply(from([1])[Symbol.asyncIterator]());
    const pending = iterator.next();
    await wait(0);
    const closing = iterator.return?.();
    let closed = false;
    void closing?.then(() => { closed = true; });
    expect((await pending).done).toBeTrue();
    expect(signals[0].aborted).toBeTrue();
    expect(closed).toBeFalse();

    never.resolve('r1');
    await closing;
    expect(disposed).toEqual(['r1']);
  });

  it('delivers final readiness failures after the finite source ends', async () => {
    const ready = deferred<void>();
    const disposed: string[] = [];
    const reader = collect(pipe(from([1]), handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => ready.promise,
      dispose: resource => { disposed.push(resource); },
    })));
    await wait(0);
    ready.reject(new Error('final readiness failed'));
    await expectAsync(reader).toBeRejectedWithError('final readiness failed');
    expect(disposed).toEqual(['r1']);
  });

  it('does not let a superseded preparation that never settles block completion', async () => {
    const source = atom<number>();
    const stale = deferred<string>();
    const output = pipe(source, handoff<number, string>({
      // Ignores the abort signal and never resolves.
      prepare: value => value === 1 ? stale.promise : `r${value}`,
      ready: () => undefined,
      dispose: () => {},
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(5);
    source.set(2);
    await wait(5);
    source.dispose();

    expect(await reader).toEqual(['r2']);
  });

  it('disposes a superseded preparation that resolves after completion', async () => {
    const source = atom<number>();
    const stale = deferred<string>();
    const disposed: string[] = [];
    const output = pipe(source, handoff<number, string>({
      prepare: value => value === 1 ? stale.promise : `r${value}`,
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }));
    const reader = collect(iterate(output));

    source.set(1);
    await wait(5);
    source.set(2);
    await wait(5);
    source.dispose();
    expect(await reader).toEqual(['r2']);
    await wait(5);
    expect(disposed).toEqual(['r2']);

    // The stale work finishes only after the output completed: it must be
    // released without being emitted or resurrecting the operator.
    stale.resolve('r1');
    await wait(5);
    expect(disposed).toEqual(['r2', 'r1']);
  });

  it('aborts and disposes the active resource when the operator iterator returns', async () => {
    const { source, emit } = controlledSource<number>();
    const signals: AbortSignal[] = [];
    const disposed: string[] = [];
    const iterator = handoff<number, string>({
      prepare: (value, signal) => { signals.push(signal); return `r${value}`; },
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }).apply(source);

    emit(1);
    expect(await iterator.next()).toEqual({ value: 'r1', done: false });

    await iterator.return?.();
    expect(signals[0].aborted).toBeTrue();
    expect(disposed).toEqual(['r1']);
  });

  it('fails and disposes the active resource when the operator iterator throws', async () => {
    const { source, emit } = controlledSource<number>();
    const disposed: string[] = [];
    const iterator = handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => undefined,
      dispose: resource => { disposed.push(resource); },
    }).apply(source);

    emit(1);
    expect(await iterator.next()).toEqual({ value: 'r1', done: false });

    await expectAsync(iterator.throw!(new Error('boom'))).toBeRejectedWithError('boom');
    expect(disposed).toEqual(['r1']);
  });

  it('fails the output when the source fails', async () => {
    const iterator = handoff<number, string>({
      prepare: value => `r${value}`,
      ready: () => undefined,
      dispose: () => {},
    }).apply({
      next: () => Promise.reject(new Error('source boom')),
    });

    await expectAsync(iterator.next()).toBeRejectedWithError('source boom');
  });
});
