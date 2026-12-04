import { abortError, combineSignals, onAbort } from './abort';
import { flow, normalizeError, type Stream } from './stream';
import type { ParserFunction } from './readers';

const LOG_PREFIX = '[httpClient]';

/** A parsed HTTP response stream with explicit request cancellation. */
export type HttpStream<T = unknown> = Stream<T> & { abort(): void };

/** Minimal transport state visible to middleware. */
export type Context = {
  url: string;
  init: RequestInit;
  fetch: typeof fetch;
};

export type HttpResult =
  | { kind: 'response'; request: Context; response: Response }
  | { kind: 'data'; request: Context; data: AsyncIterable<unknown> };

export type Middleware = (
  next: (context: Context) => Promise<HttpResult>,
) => (context: Context) => Promise<HttpResult>;

export type RequestTransform = (context: Context) => Context;

export type HttpClient = {
  withDefaults(...middlewares: readonly Middleware[]): HttpClient;
  /**
   * Creates a request stream and starts the middleware/fetch pipeline
   * immediately, before a subscriber or iterator attaches. The eager start
   * keeps abort and timeout wiring live from the moment the stream exists, and
   * means header/status middleware and the transport can run while the caller
   * is still wiring consumers. Only the first iteration consumes that initial
   * run; later iterations start a fresh request. Call {@link HttpStream.abort}
   * to cancel an unconsumed or active request.
   */
  request<T>(
    url: string,
    parser: ParserFunction<T>,
    init?: RequestInit,
  ): HttpStream<T>;
};

export type HttpClientOptions = {
  baseUrl?: string | URL;
  middlewares?: readonly Middleware[];
};

type HttpContextError = Error & {
  context?: Context;
  status?: number;
};

const cloneRequest = (
  context: Context,
  patch: Partial<Context> = {},
): Context => ({
  ...context,
  ...patch,
  init: {
    ...context.init,
    ...patch.init,
    headers: patch.init?.headers ?? new Headers(context.init.headers),
  },
});

const withHeader = (
  context: Context,
  name: string,
  value: string,
): Context => {
  const headers = new Headers(context.init.headers);
  headers.set(name, value);
  return cloneRequest(context, { init: { ...context.init, headers } });
};

const methodOf = (context: Context): string => context.init.method ?? 'GET';

const RETRYABLE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE', 'TRACE']);
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Default retry policy: idempotent methods only, and only for transport
 * failures or retryable statuses (404 and other client errors are not
 * retried). Aborted requests surface immediately instead of burning through
 * the retry backoff schedule.
 */
const isRetryableError = (error: unknown, context: Context): boolean => {
  if ((error as Error | undefined)?.name === 'AbortError') return false;
  if (!RETRYABLE_METHODS.has(methodOf(context).toUpperCase())) return false;
  const status = (error as HttpContextError | undefined)?.status;
  return status === undefined || RETRYABLE_STATUS.has(status);
};

// `Array.isArray` alone cannot narrow `readonly Middleware[]` out of a union
// (readonly arrays are not assignable to `any[]`), so a custom guard is needed.
const isMiddlewareList = (
  value: readonly Middleware[] | HttpClientOptions | undefined,
): value is readonly Middleware[] => Array.isArray(value);

const normalizeHttpClientOptions = (
  options: readonly Middleware[] | HttpClientOptions | undefined,
): { baseUrl?: string; middlewares: readonly Middleware[] } => {
  if (isMiddlewareList(options)) {
    return { middlewares: options };
  }

  return {
    baseUrl: options?.baseUrl != null ? String(options.baseUrl) : undefined,
    middlewares: options?.middlewares ?? [],
  };
};

const getDefaultBaseUrl = (): string | undefined => {
  if (typeof globalThis.location?.href === 'string' && globalThis.location.href.length > 0) {
    return globalThis.location.href;
  }

  return 'http://localhost/';
};

const resolveRequestUrl = (url: string, baseUrl?: string): string => {
  try {
    return new URL(url).toString();
  } catch {
    const resolvedBaseUrl = baseUrl ?? getDefaultBaseUrl();
    if (resolvedBaseUrl) {
      // Conventional base-URL joining: a relative path extends the base path
      // (baseUrl 'https://api.test/v1' + 'users' → 'https://api.test/v1/users').
      // Plain RFC 3986 resolution would discard the '/v1' segment.
      return new URL(
        url.replace(/^\/+/, ''),
        resolvedBaseUrl.replace(/\/+$/, '') + '/',
      ).toString();
    }
  }

  return url;
};

const prepareRequestInit = (init: RequestInit): RequestInit => {
  const headers = new Headers(init.headers);
  let body = init.body;

  // Preserve raw string bodies without letting Request auto-inject
  // `text/plain;charset=UTF-8` when the caller did not ask for a content type.
  if (typeof body === 'string' && !headers.has('Content-Type')) {
    body = new Blob([body]);
  }

  return {
    ...init,
    headers,
    body,
  };
};

// ─── Middleware ───────────────────────────────────────────────────────────────

/** Adapts pure request-state transformations into middleware. */
export const useRequest = (...transforms: readonly RequestTransform[]): Middleware =>
  (next) => (context) => next(
    transforms.reduce((current, transform) => transform(current), context),
  );

/**
 * Adds a bearer token and retries one time after a 401.
 *
 * Concurrent 401 responses within one middleware instance share a single
 * in-flight refresh. The coordination slot clears when that refresh settles,
 * so a later authentication cycle performs a fresh refresh; separate
 * middleware instances never share tokens or refresh work.
 */
export const useOauth = ({
  getToken,
  refreshToken,
  shouldRetry = () => true,
}: {
  getToken: () => Promise<string>;
  refreshToken: () => Promise<string>;
  shouldRetry?: (context: Context) => boolean;
}): Middleware => {
  let refreshing: Promise<string> | undefined;
  const refresh = (): Promise<string> => {
    if (!refreshing) {
      refreshing = Promise.resolve()
        .then(() => refreshToken())
        .finally(() => { refreshing = undefined; });
    }
    return refreshing;
  };

  return (next) => async (context) => {
    const authenticated = withHeader(
      context,
      'Authorization',
      `Bearer ${await getToken()}`,
    );

    try {
      return await next(authenticated);
    } catch (error) {
      const httpError = error as HttpContextError;
      const retryContext = httpError.context;

      if (httpError.status !== 401 || !retryContext || !shouldRetry(retryContext)) {
        throw normalizeError(error);
      }

      const token = await refresh();
      // A caller that aborted while the shared refresh was in flight must not
      // trigger another network attempt.
      retryContext.init.signal?.throwIfAborted();
      return next(withHeader(
        retryContext,
        'Authorization',
        `Bearer ${token}`,
      ));
    }
  };
};

/**
 * Retries failed requests with exponential backoff.
 *
 * The default policy retries only idempotent methods (`GET`, `HEAD`,
 * `OPTIONS`, `PUT`, `DELETE`, `TRACE`) and only for transport failures or
 * statuses `408`, `425`, `429`, `500`, `502`, `503`, `504`. Aborts are never
 * retried by the default policy. A custom `shouldRetry` replaces the default
 * policy, for example to retry a POST with an idempotency key that the server
 * honors. An aborted request signal always stops retries.
 *
 * Each attempt reuses the request body from `RequestInit`. Use replayable
 * bodies such as strings or blobs. A consumed `ReadableStream` cannot be reused.
 */
export const useRetry = (
  maxRetries = 3,
  backoffBase = 1000,
  shouldRetry: (error: unknown, context: Context) => boolean = isRetryableError,
): Middleware =>
  (next) => async (context) => {
    const { signal } = context.init;
    for (let retry = 0; ; retry++) {
      signal?.throwIfAborted();
      try {
        return await next(cloneRequest(context));
      } catch (error) {
        signal?.throwIfAborted();
        if (retry >= maxRetries || !shouldRetry(error, context)) {
          throw normalizeError(error);
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            stop?.();
            resolve();
          }, backoffBase * 2 ** retry);
          const stop = signal ? onAbort(signal, reason => {
            clearTimeout(timer);
            reject(reason);
          }) : undefined;
        });
      }
    }
  };

export const useFallback = (
  handler: (error: unknown, context: Context) => AsyncIterable<unknown>,
): Middleware =>
  (next) => async (context) => {
    try {
      return await next(context);
    } catch (error) {
      return { kind: 'data', request: context, data: handler(error, context) };
    }
  };

export const useLogger = (
  logger: (message: string) => void = console.log,
): Middleware =>
  (next) => async (context) => {
    logger(`Request: ${methodOf(context)} ${context.url}`);
    const result = await next(context);
    const status = result.kind === 'response' ? result.response.status : 'No Response';
    logger(`Response: ${status} ${result.request.url}`);
    return result;
  };

/**
 * Fails a request when the response is not acquired within `ms`.
 *
 * The timer covers response acquisition only: it stops when the wrapped
 * handler resolves, which for the built-in transport is when `fetch` returns a
 * `Response`, before any parser reads the body. A stalled body is not timed
 * out; combine the request signal with a total-deadline controller, or abort
 * the stream, when body consumption must be bounded too.
 */
export const useTimeout = (ms: number): Middleware =>
  (next) => async (context) => {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);

    const signal = context.init.signal
      ? combineSignals(context.init.signal, controller.signal)
      : controller.signal;

    try {
      return await next(cloneRequest(context, {
        init: { ...context.init, signal },
      }));
    } catch (error) {
      if ((error as Error)?.name === 'AbortError' && timedOut) {
        throw new Error(
          `${LOG_PREFIX} Request timed out for ${methodOf(context)} ${context.url}`,
        );
      }
      throw normalizeError(error);
    } finally {
      clearTimeout(timeoutId);
    }
  };

// ─── Client ───────────────────────────────────────────────────────────────────

export const createHttpClient = (
  options: readonly Middleware[] | HttpClientOptions = [],
): HttpClient => {
  const { baseUrl, middlewares } = normalizeHttpClientOptions(options);
  const defaultFetch = globalThis.fetch.bind(globalThis);

  const execute = async (context: Context): Promise<HttpResult> => {
    const request = new Request(resolveRequestUrl(context.url, baseUrl), prepareRequestInit(context.init));
    const response = await context.fetch(request);

    if (!response.ok) {
      // Cancel the error body so the connection is released back to the
      // keep-alive pool instead of being held until the body drains or GC.
      void response.body?.cancel().catch(() => {});

      const error = new Error(
        `${LOG_PREFIX} HTTP Error: ${response.status} ${response.statusText} for ${request.method} ${request.url}`,
      ) as HttpContextError;
      error.status = response.status;
      error.context = context;
      throw error;
    }

    return { kind: 'response', request: context, response };
  };

  const run = middlewares.reduceRight<(context: Context) => Promise<HttpResult>>(
    (next, middleware) => middleware(next),
    execute,
  );

  const request = <T>(
    url: string,
    parser: ParserFunction<T>,
    init: RequestInit = {},
  ): HttpStream<T> => {
    // `stream.abort()` owns this controller; per-iteration controllers below
    // are aborted by their own consumer. Sharing one controller across
    // iterations would permanently poison every later fetch.
    const streamController = new AbortController();
    const createContext = (signal: AbortSignal): Context => ({
      url,
      init: { ...init, signal },
      fetch: defaultFetch,
    });

    // Start the transport eagerly so abort/timeout wiring is live before the
    // first consumer attaches. Only the first iteration consumes this run;
    // re-iterations start a fresh fetch instead of sharing (and exhausting)
    // a single Response body.
    let initialController: AbortController | null = new AbortController();
    let initialRun: Promise<HttpResult> | null = run(createContext(
      combineSignals(init.signal, streamController.signal, initialController.signal),
    ));
    initialRun.catch(() => { /* avoid unhandled rejection when nobody iterates */ });

    const stream = flow<T>(async function* (consumerSignal) {
      // Tie consumer cancellation (for-await break, early return, or a
      // flow restart) to this iteration's request so in-flight fetches are
      // aborted without affecting later iterations.
      const controller = initialController ?? new AbortController();
      initialController = null;
      const requestSignal = combineSignals(init.signal, streamController.signal, controller.signal);
      const onConsumerAbort = () => controller.abort(abortError());
      consumerSignal?.addEventListener('abort', onConsumerAbort, { once: true });

      // A parser can be parked inside response.json()/text() when the
      // consumer cancels. Racing each pull against cancellation releases the
      // reader immediately; the finally block also cancels the body when the
      // cancellation did not already error it.
      let stopAbort = () => {};
      const aborted = new Promise<never>((_resolve, reject) => {
        if (consumerSignal?.aborted) {
          reject(consumerSignal.reason);
          return;
        }
        const listener = () => reject(consumerSignal?.reason);
        consumerSignal?.addEventListener('abort', listener, { once: true });
        stopAbort = () => consumerSignal?.removeEventListener('abort', listener);
      });
      void aborted.catch(() => {});

      const pump = async function* (
        source: AsyncIterable<T>,
        response?: Response,
      ): AsyncGenerator<T> {
        const iterator = source[Symbol.asyncIterator]();
        try {
          while (true) {
            const pending = iterator.next();
            // The race may discard this pull when cancellation wins; keep its
            // eventual rejection from becoming unhandled.
            void pending.catch(() => {});
            const item = await Promise.race([pending, aborted]);
            if (item.done) return;
            yield item.value;
          }
        } finally {
          if (consumerSignal?.aborted) {
            try { void Promise.resolve(iterator.return?.()).catch(() => {}); } catch { /* already closed */ }
            try { void response?.body?.cancel().catch(() => {}); } catch { /* body locked or consumed */ }
          }
        }
      };

      try {
        const resultPromise = initialRun ?? run(createContext(requestSignal));
        initialRun = null;

        const result = await resultPromise;
        if (result.kind === 'data') {
          yield* pump(result.data as AsyncIterable<T>);
          return;
        }
        yield* pump(parser(result.response), result.response);
      } catch (error) {
        if (consumerSignal?.aborted) return;
        throw error;
      } finally {
        stopAbort();
        consumerSignal?.removeEventListener('abort', onConsumerAbort);
      }
    }) as HttpStream<T>;

    stream.abort = () => streamController.abort(abortError());
    return stream;
  };

  return {
    withDefaults: (...additional) => createHttpClient({
      baseUrl,
      middlewares: [...middlewares, ...additional],
    }),
    request,
  };
};

export type { ParserFunction } from './readers';
