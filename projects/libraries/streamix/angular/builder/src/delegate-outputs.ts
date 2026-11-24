interface ObservableLike<T> {
  subscribe(observer: {
    next(value: T): void;
    error(error: unknown): void;
    complete(): void;
  }): { unsubscribe(): void };
}

interface BuilderRunLike<T> {
  readonly output: ObservableLike<T>;
  stop(): Promise<void>;
}

/**
 * Streams the delegate's output while it runs, releasing the scheduled target
 * once it completes or fails.
 */
export async function* delegateOutputs<T>(
  run: BuilderRunLike<T>,
  signal: AbortSignal,
): AsyncGenerator<T> {
  const pending: T[] = [];
  let failure: { error: unknown } | undefined;
  let failed = false;
  let finished = false;
  let notify: (() => void) | undefined;

  const wake = () => notify?.();
  signal.addEventListener('abort', wake, { once: true });
  let subscription: { unsubscribe(): void } | undefined;
  try {
    if (signal.aborted) return;
    subscription = run.output.subscribe({
      next: (output) => {
        pending.push(output);
        notify?.();
      },
      error: (error) => {
        failure = { error };
        notify?.();
      },
      complete: () => {
        finished = true;
        notify?.();
      },
    });

    while (!signal.aborted && (!finished || pending.length > 0 || failure !== undefined)) {
      if (pending.length > 0) {
        yield pending.shift() as T;
      } else if (failure) {
        throw failure.error;
      } else {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    signal.removeEventListener('abort', wake);
    let unsubscribeFailure: { error: unknown } | undefined;
    try {
      subscription?.unsubscribe();
    } catch (error) {
      unsubscribeFailure = { error };
    }
    try {
      await run.stop();
    } catch (error) {
      if (!failed && !unsubscribeFailure) throw error;
    }
    if (!failed && unsubscribeFailure) throw unsubscribeFailure.error;
  }
}
