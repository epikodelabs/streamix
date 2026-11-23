import { raceAbort } from './abort';
import { fromTask } from './task';
import type { Stream } from './stream';

let callbackId = 0;

/**
 * Creates a JSONP request stream.
 *
 * @param url Request URL; the callback parameter is appended.
 * @param callbackParam Name of the callback query parameter.
 * @param timeout Optional time in milliseconds after which a request that has
 * not invoked its callback nor failed is rejected. The callback, script, and
 * timer are released on success, error, timeout, or cancellation.
 * @throws {RangeError} When `timeout` is negative or not finite.
 */
export function jsonp<T = unknown>(
  url: string,
  callbackParam = 'callback',
  timeout?: number,
): Stream<T> {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
    throw new RangeError('jsonp() timeout must be a non-negative finite number');
  }

  return fromTask<T>(async (signal) => {
    if (typeof document === 'undefined' || typeof window === 'undefined' || !document.head) {
      throw new Error('JSONP requires a browser environment');
    }

    const callbackName = `${callbackParam}_${Date.now().toString(36)}_${callbackId++}`;
    const script = document.createElement('script');
    const fullUrl = `${url}${url.includes('?') ? '&' : '?'}${callbackParam}=${encodeURIComponent(callbackName)}`;
    const globals = window as unknown as Record<string, unknown>;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = new Promise<T>((resolve, reject) => {
      globals[callbackName] = resolve;
      script.onerror = () => reject(new Error(`JSONP request failed: ${fullUrl}`));
      if (timeout !== undefined) {
        timer = setTimeout(
          () => reject(new Error(`JSONP request timed out after ${timeout}ms: ${fullUrl}`)),
          timeout,
        );
      }
    });

    script.src = fullUrl;
    document.head.appendChild(script);

    try {
      return await raceAbort(signal, result);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      delete globals[callbackName];
      script.remove();
    }
  });
}
