import { AsyncQueue, flow, normalizeError, type MaybePromise, type Stream } from './stream';

const CONNECTING = 0;
const OPEN = 1;

export type WebSocketData = Parameters<WebSocket['send']>[0];

export type WebSocketCodec<T> = {
  encode(value: T): WebSocketData;
  decode(data: unknown): T;
};

export type WebSocketFactory = (url: string) => MaybePromise<WebSocket>;

export type WebSocketOptions<T> = {
  codec: WebSocketCodec<T>;
  factory?: WebSocketFactory;
  /**
   * Maximum buffered incoming messages per consumer. Exceeding it fails the
   * stream with a descriptive error instead of retaining frames without
   * bound. Omit for unbounded retention.
   */
  maxIncoming?: number;
  /**
   * Maximum messages queued while the socket is still connecting. An
   * additional send is dropped, `send()` returns `false`, and the first drop
   * logs a warning. Omit for unbounded queueing.
   */
  maxOutgoing?: number;
  /**
   * Decode-error policy. The default `fail` terminates the stream; `skip`
   * drops the undecodable frame and keeps delivering later frames.
   */
  codecError?: 'fail' | 'skip';
  /** Receives errors for frames skipped under `codecError: 'skip'`. */
  onCodecError?: (error: unknown, data: unknown) => void;
};

export type WebSocketStream<T = unknown> = Stream<T> & {
  /**
   * Encodes and sends a message.
   *
   * Returns `true` when the message was handed to the socket or queued while
   * it was still connecting. Returns `false` without sending when the stream
   * is closed, the socket is closing or closed, encoding fails, or the
   * pre-open queue reached `maxOutgoing`. Dropped sends are deliberate
   * no-ops; callers that need to react can check the result.
   */
  send(message: T): boolean;
  close(): void;
};

const isPromiseLike = <T>(value: MaybePromise<T>): value is PromiseLike<T> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as PromiseLike<T>).then === 'function';

export const jsonWebSocketCodec: WebSocketCodec<unknown> = {
  encode: (value) => JSON.stringify(value),
  decode: (data) => {
    if (typeof data !== 'string') {
      throw new TypeError('Expected a text WebSocket message');
    }
    return JSON.parse(data);
  },
};

export const textWebSocketCodec: WebSocketCodec<string> = {
  encode: (value) => value,
  decode: (data) => {
    if (typeof data !== 'string') {
      throw new TypeError('Expected a text WebSocket message');
    }
    return data;
  },
};

/**
 * Creates a WebSocket-backed stream.
 *
 * Incoming message delivery is multicast: every active consumer receives each
 * decoded message, and ending one consumer's iteration releases only that
 * consumer. The connection stays open for the remaining consumers and for
 * {@link WebSocketStream.send} until {@link WebSocketStream.close} is called
 * or the socket terminates.
 *
 * Failure is fail-fast: a socket error, decode failure, or factory rejection
 * discards frames that were accepted but not yet delivered and surfaces the
 * error to every active consumer. {@link WebSocketStream.close} is the
 * graceful path and drains already-buffered frames before completing.
 */
export function webSocket<T>(
  url: string,
  options: WebSocketOptions<T>,
): WebSocketStream<T> {
  const { codec } = options;
  for (const name of ['maxIncoming', 'maxOutgoing'] as const) {
    const value = options[name];
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new RangeError(`webSocket() ${name} must be a non-negative integer`);
    }
  }
  const incomingLimit = options.maxIncoming;
  const outgoingLimit = options.maxOutgoing;
  const factory = options.factory ?? ((target: string) => new WebSocket(target));
  const consumers = new Set<AsyncQueue<T>>();
  // Messages that arrived before any consumer attached are held for the next
  // one, matching the stream's graceful-completion buffering contract.
  const pending: T[] = [];
  const outgoing: WebSocketData[] = [];

  let socket: WebSocket | undefined;
  let cleanup: (() => void) | undefined;
  let closed = false;
  let failure: Error | undefined;
  let outgoingOverflowWarned = false;

  const incomingLimitError = () =>
    new Error(`WebSocket incoming queue limit exceeded (${incomingLimit})`);

  const closeSocket = () => {
    if (socket && (socket.readyState === CONNECTING || socket.readyState === OPEN)) {
      socket.close();
    }
  };

  const release = () => {
    cleanup?.();
    cleanup = undefined;
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    outgoing.length = 0;
    for (const incoming of consumers) incoming.close();
    release();
  };

  const fail = (error: unknown) => {
    if (closed) return;
    failure = normalizeError(error);
    closed = true;
    outgoing.length = 0;
    pending.length = 0;
    for (const incoming of consumers) incoming.fail(failure);
    release();
    closeSocket();
  };

  const sendEncoded = (data: WebSocketData, queued: boolean): boolean => {
    try {
      socket!.send(data);
      return true;
    } catch (error) {
      console.warn(
        queued
          ? 'Failed to send queued WebSocket message:'
          : 'Failed to send WebSocket message:',
        error,
      );
      return false;
    }
  };

  const attachSocket = (ws: WebSocket) => {
    socket = ws;
    if (closed) {
      closeSocket();
      return;
    }

    const onOpen = () => {
      if (closed) {
        closeSocket();
        return;
      }

      while (outgoing.length && ws.readyState === OPEN) {
        sendEncoded(outgoing.shift()!, true);
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (closed) return;
      try {
        const value = codec.decode(event.data);
        if (consumers.size === 0) {
          if (incomingLimit !== undefined && pending.length >= incomingLimit) {
            fail(incomingLimitError());
            return;
          }
          pending.push(value);
          return;
        }
        for (const incoming of consumers) {
          if (incomingLimit !== undefined && incoming.size >= incomingLimit && !incoming.waiting) {
            fail(incomingLimitError());
            return;
          }
          incoming.push(value);
        }
      } catch (error) {
        if (options.codecError === 'skip') {
          if (options.onCodecError) options.onCodecError(error, event.data);
          else console.warn('Skipping undecodable WebSocket frame:', error);
          return;
        }
        fail(error);
      }
    };

    const onClose = () => finish();
    const onError = () => fail(new Error('WebSocket error'));

    ws.addEventListener('open', onOpen);
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    ws.addEventListener('error', onError);

    cleanup = () => {
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
      ws.removeEventListener('error', onError);
    };

    if (ws.readyState === OPEN) onOpen();
  };

  let init: Promise<void>;
  try {
    const created = factory(url);

    if (isPromiseLike(created)) {
      init = Promise.resolve(created)
        .then((ws) => {
          if (!ws) throw new Error('WebSocket factory returned no socket');
          attachSocket(ws);
        })
        .catch((error) => {
          fail(error);
        });
    } else {
      if (!created) throw new Error('WebSocket factory returned no socket');
      attachSocket(created);
      init = Promise.resolve();
    }
  } catch (error) {
    fail(error);
    init = Promise.resolve();
  }

  const stream = flow<T>(async function* (signal) {
    const incoming = new AsyncQueue<T>();
    if (pending.length > 0) {
      for (const value of pending.splice(0)) incoming.push(value);
    }
    consumers.add(incoming);
    if (failure) incoming.fail(failure);
    else if (closed) incoming.close();
    // Aborting one consumer must wake only its own pending read; the shared
    // connection and every other consumer keep running.
    const abort = () => incoming.close();
    signal.addEventListener('abort', abort, { once: true });

    try {
      await init;
      if (failure) throw failure;

      while (!signal.aborted) {
        const result = await incoming.next();
        if (result.done) return;
        yield result.value;
      }
    } finally {
      signal.removeEventListener('abort', abort);
      consumers.delete(incoming);
      incoming.close();
    }
  }) as WebSocketStream<T>;

  stream.send = (message): boolean => {
    if (closed) return false;

    let data: WebSocketData;
    try {
      data = codec.encode(message);
    } catch (error) {
      console.warn('Failed to encode WebSocket message:', error);
      return false;
    }

    if (!socket || socket.readyState === CONNECTING) {
      if (outgoingLimit !== undefined && outgoing.length >= outgoingLimit) {
        if (!outgoingOverflowWarned) {
          outgoingOverflowWarned = true;
          console.warn(`WebSocket outgoing queue limit exceeded (${outgoingLimit}); dropping messages.`);
        }
        return false;
      }
      outgoing.push(data);
      return true;
    }

    if (socket.readyState === OPEN) {
      return sendEncoded(data, false);
    }

    // CLOSING and CLOSED sockets drop the message deliberately; the return
    // value makes the drop observable without throwing from send().
    return false;
  };

  stream.close = () => {
    if (closed) return;
    finish();
    closeSocket();
    release();
  };

  return stream;
}
