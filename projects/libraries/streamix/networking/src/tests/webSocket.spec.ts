import {
    jsonWebSocketCodec,
    textWebSocketCodec,
    webSocket,
    type WebSocketCodec,
} from '@epikodelabs/streamix/networking';
import { idescribe } from './env.spec';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  throwOnSend = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  addEventListener(event: string, handler: any) {
    (this as any)[`on${event}`] = handler;
  }

  removeEventListener(event: string, _handler: any) {
    (this as any)[`on${event}`] = null;
  }

  send(data: unknown) {
    if (this.throwOnSend) throw new Error('Send failed');
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
    this.onclose?.();
  }

  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }

  triggerMessage(data: any) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }

  triggerRawMessage(data: unknown) {
    this.onmessage?.({ data } as MessageEvent);
  }

  triggerClose() {
    this.readyState = 3;
    this.onclose?.();
  }

  triggerError() {
    this.onerror?.(new Event('error'));
  }
}

idescribe('webSocket', () => {
  let lastWs: MockWebSocket;
  let factory: jasmine.Spy;

  beforeEach(() => {
    factory = jasmine.createSpy('WebSocketFactory').and.callFake((url: string) => {
      lastWs = new MockWebSocket(url);
      return lastWs as any;
    });
  });

  it('emits incoming JSON messages with the JSON codec', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const iterator = stream[Symbol.asyncIterator]();

    setTimeout(() => {
      lastWs.triggerMessage({ msg: 123 });
      lastWs.triggerClose();
    }, 1);

    const value = await iterator.next();
    expect(value.value).toEqual({ msg: 123 });
  });

  it('sends queued JSON messages after open', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });

    stream.send({ cmd: 'first' });
    stream.send({ cmd: 'second' });
    lastWs.triggerOpen();

    expect(lastWs.sent).toEqual([
      JSON.stringify({ cmd: 'first' }),
      JSON.stringify({ cmd: 'second' }),
    ]);
  });

  it('rejects a pending read when an asynchronous factory returns no socket', async () => {
    const stream = webSocket('ws://test', {
      factory: () => Promise.resolve(undefined as unknown as WebSocket),
      codec: textWebSocketCodec,
    });
    const iterator = stream[Symbol.asyncIterator]();
    try {
      await expectAsync(iterator.next()).toBeRejectedWithError(/factory .*socket/i);
    } finally {
      await iterator.return?.();
    }
  });

  it('flushes queued messages before later sends when an async factory returns an open socket', async () => {
    const connection = Promise.withResolvers<WebSocket>();
    const socket = new MockWebSocket('ws://test');
    socket.readyState = 1;
    const stream = webSocket('ws://test', { factory: () => connection.promise, codec: textWebSocketCodec });
    try {
      stream.send('queued first');
      stream.send('queued second');
      connection.resolve(socket as unknown as WebSocket);
      await connection.promise;
      stream.send('later');
      expect(socket.sent).toEqual(['queued first', 'queued second', 'later']);
    } finally { stream.close(); }
  });

  it('sends immediately when a synchronous factory returns an open socket', () => {
    const socket = new MockWebSocket('ws://test');
    socket.readyState = 1;
    const stream = webSocket('ws://test', { factory: () => socket as unknown as WebSocket, codec: textWebSocketCodec });
    try {
      expect(stream.send('ready')).toBeTrue();
      expect(socket.sent).toEqual(['ready']);
    } finally { stream.close(); }
  });

  it('reports dropped sends on closing, closed, and stream-closed sockets', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    expect(stream.send({ queued: true })).toBeTrue();

    lastWs.readyState = 2;
    expect(stream.send({ closing: true })).toBeFalse();
    lastWs.readyState = 3;
    expect(stream.send({ closed: true })).toBeFalse();

    stream.close();
    expect(stream.send({ afterClose: true })).toBeFalse();
    expect(lastWs.sent).toEqual([]);
  });

  it('supports the text codec', async () => {
    const stream = webSocket('ws://test', {
      factory,
      codec: textWebSocketCodec,
    });
    const iterator = stream[Symbol.asyncIterator]();

    stream.send('hello');
    lastWs.triggerOpen();
    expect(lastWs.sent).toEqual(['hello']);

    setTimeout(() => {
      lastWs.triggerRawMessage('world');
      lastWs.triggerClose();
    }, 1);

    expect((await iterator.next()).value).toBe('world');
  });

  it('multicasts messages and keeps other consumers alive when one stops', async () => {
    const stream = webSocket<string>('ws://test', { factory, codec: textWebSocketCodec });
    const first = stream[Symbol.asyncIterator]();
    const second = stream[Symbol.asyncIterator]();
    const close = spyOn(lastWs, 'close').and.callThrough();

    const firstRead = first.next();
    const secondRead = second.next();
    lastWs.triggerRawMessage('hello');
    expect((await firstRead).value).toBe('hello');
    expect((await secondRead).value).toBe('hello');

    await first.return?.();
    expect(close).not.toHaveBeenCalled();

    const remaining = second.next();
    lastWs.triggerRawMessage('again');
    expect((await remaining).value).toBe('again');

    stream.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('supports a custom codec', async () => {
    type Message = { value: number };
    const codec: WebSocketCodec<Message> = {
      encode: (message) => `v:${message.value}`,
      decode: (data) => ({ value: Number(String(data).slice(2)) }),
    };

    const stream = webSocket<Message>('ws://test', { factory, codec });
    const iterator = stream[Symbol.asyncIterator]();

    stream.send({ value: 7 });
    lastWs.triggerOpen();
    expect(lastWs.sent).toEqual(['v:7']);

    setTimeout(() => {
      lastWs.triggerRawMessage('v:9');
      lastWs.triggerClose();
    }, 1);

    expect((await iterator.next()).value).toEqual({ value: 9 });
  });


  it('propagates factory failures without creating an unhandled initialization path', async () => {
    const failedFactory = jasmine
      .createSpy('WebSocketFactory')
      .and.rejectWith(new Error('synapse failed'));
    const stream = webSocket<any>('ws://test', { factory: failedFactory, codec: jsonWebSocketCodec });

    await expectAsync(stream[Symbol.asyncIterator]().next()).toBeRejectedWithError(
      'synapse failed',
    );
  });

  it('rejects non-text frames when using the JSON codec', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const next = stream[Symbol.asyncIterator]().next();

    setTimeout(() => lastWs.triggerRawMessage(new Uint8Array([1, 2, 3])), 1);

    await expectAsync(next).toBeRejectedWithError('Expected a text WebSocket message');
  });

  it('propagates socket errors', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const next = stream[Symbol.asyncIterator]().next();

    setTimeout(() => lastWs.triggerError(), 1);

    await expectAsync(next).toBeRejectedWithError('WebSocket error');
  });

  it('propagates decode errors', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const next = stream[Symbol.asyncIterator]().next();

    setTimeout(() => lastWs.triggerRawMessage('{'), 1);

    await expectAsync(next).toBeRejected();
  });

  it('warns and drops messages that fail to encode', () => {
    const codec: WebSocketCodec<string> = {
      encode: () => {
        throw new Error('encode failed');
      },
      decode: String,
    };
    const warn = spyOn(console, 'warn');
    const stream = webSocket('ws://test', { factory, codec });

    expect(stream.send('boom')).toBeFalse();
    lastWs.triggerOpen();

    expect(warn).toHaveBeenCalled();
    expect(lastWs.sent).toEqual([]);
  });

  it('warns if socket.send throws for an open socket', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    lastWs.triggerOpen();
    lastWs.throwOnSend = true;
    const warn = spyOn(console, 'warn');

    stream.send({ cmd: 'boom' });

    expect(warn).toHaveBeenCalled();
  });

  it('warns if flushing a queued message fails', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    stream.send({ cmd: 'queued' });
    lastWs.throwOnSend = true;
    const warn = spyOn(console, 'warn');

    lastWs.triggerOpen();

    expect(warn).toHaveBeenCalled();
  });

  it('does not queue sends after the native socket starts closing', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    lastWs.readyState = 2;

    stream.send({ cmd: 'nope' });

    expect(lastWs.sent).toEqual([]);
  });

  it('fails a consumer that exceeds the incoming queue limit', async () => {
    const stream = webSocket<string>('ws://test', {
      factory,
      codec: textWebSocketCodec,
      maxIncoming: 1,
    });
    const iterator = stream[Symbol.asyncIterator]();

    lastWs.triggerRawMessage('first');
    expect((await iterator.next()).value).toBe('first');

    lastWs.triggerRawMessage('buffered');
    lastWs.triggerRawMessage('overflow');

    await expectAsync(iterator.next()).toBeRejectedWithError(/incoming queue limit exceeded \(1\)/);
  });

  it('drops pre-open sends beyond the outgoing queue limit', () => {
    const stream = webSocket<string>('ws://test', {
      factory,
      codec: textWebSocketCodec,
      maxOutgoing: 1,
    });

    expect(stream.send('one')).toBeTrue();
    expect(stream.send('two')).toBeFalse();
    lastWs.triggerOpen();
    expect(lastWs.sent).toEqual(['one']);
    stream.close();
  });

  it('skips undecodable frames when configured', async () => {
    const errors: unknown[] = [];
    const stream = webSocket<any>('ws://test', {
      factory,
      codec: jsonWebSocketCodec,
      codecError: 'skip',
      onCodecError: error => errors.push(error),
    });
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    lastWs.triggerRawMessage('{');
    expect(errors.length).toBe(1);

    lastWs.triggerRawMessage('{"ok":1}');
    expect((await pending).value).toEqual({ ok: 1 });
    stream.close();
  });

  it('keeps the connection usable after skipping a malformed frame', async () => {
    const errors: unknown[] = [];
    const stream = webSocket<any>('ws://test', {
      factory,
      codec: jsonWebSocketCodec,
      codecError: 'skip',
      onCodecError: error => errors.push(error),
    });
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();

    lastWs.triggerOpen();
    lastWs.triggerRawMessage('{');
    expect(errors.length).toBe(1);

    // Skipping is per-frame: outbound sends and later inbound frames continue.
    expect(stream.send({ after: 'skip' })).toBeTrue();
    expect(lastWs.sent).toEqual([JSON.stringify({ after: 'skip' })]);

    lastWs.triggerRawMessage('{"ok":2}');
    expect((await pending).value).toEqual({ ok: 2 });

    stream.close();
    expect((await iterator.next()).done).toBeTrue();
  });

  it('closes the socket when the default codec policy fails the stream', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const closeSpy = spyOn(lastWs, 'close').and.callThrough();
    const iterator = stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    await Promise.resolve();

    lastWs.triggerRawMessage('{');

    await expectAsync(pending).toBeRejected();
    expect(closeSpy).toHaveBeenCalled();
    expect(lastWs.readyState).toBe(3);
  });

  it('rejects invalid queue limits', () => {
    expect(() => webSocket('ws://test', { factory, codec: textWebSocketCodec, maxIncoming: -1 }))
      .toThrowError(RangeError, /maxIncoming/);
    expect(() => webSocket('ws://test', { factory, codec: textWebSocketCodec, maxOutgoing: 1.5 }))
      .toThrowError(RangeError, /maxOutgoing/);
  });

  it('discards accepted frames when the socket fails before delivery', async () => {
    const stream = webSocket<string>('ws://test', { factory, codec: textWebSocketCodec });
    const iterator = stream[Symbol.asyncIterator]();

    lastWs.triggerRawMessage('one');
    lastWs.triggerRawMessage('two');
    lastWs.triggerError();

    await expectAsync(iterator.next()).toBeRejectedWithError('WebSocket error');
  });

  it('discards earlier valid frames when a later frame fails to decode', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const iterator = stream[Symbol.asyncIterator]();

    lastWs.triggerRawMessage('{"ok":1}');
    lastWs.triggerRawMessage('{');

    await expectAsync(iterator.next()).toBeRejected();
  });

  it('drains buffered messages before graceful socket completion', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const iterator = stream[Symbol.asyncIterator]();

    lastWs.triggerMessage({ buffered: true });
    lastWs.triggerClose();

    expect((await iterator.next()).value).toEqual({ buffered: true });
    expect((await iterator.next()).done).toBe(true);
  });

  it('completes gracefully when stream.close() is called', async () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    const iterator = stream[Symbol.asyncIterator]();
    const next = iterator.next();

    stream.close();

    expect((await next).done).toBe(true);
  });

  it('does not send after stream.close()', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    lastWs.triggerOpen();

    stream.close();
    stream.send({ cmd: 'after-close' });

    expect(lastWs.sent).toEqual([]);
  });

  it('closes and drops queued messages when close() is called before open', () => {
    const stream = webSocket<any>('ws://test', { factory, codec: jsonWebSocketCodec });
    spyOn(lastWs, 'close').and.callThrough();

    stream.send({ cmd: 'queued' });
    stream.close();

    expect(lastWs.close).toHaveBeenCalled();
    expect(lastWs.sent).toEqual([]);
  });

  it('closes a socket created after close() when the factory resolves asynchronously', async () => {
    let resolveSocket!: (value: WebSocket) => void;
    const delayedFactory = jasmine.createSpy('WebSocketFactory').and.returnValue(
      new Promise<WebSocket>((resolve) => {
        resolveSocket = resolve;
      }),
    );

    const stream = webSocket<any>('ws://test', { factory: delayedFactory, codec: jsonWebSocketCodec });
    stream.close();

    const ws = new MockWebSocket('ws://test');
    resolveSocket(ws as any);
    await Promise.resolve();
    await Promise.resolve();

    expect(ws.readyState).toBe(3);
  });

  it('uses the default factory when none is provided', async () => {
    const originalWebSocket = (globalThis as any).WebSocket;
    (globalThis as any).WebSocket = MockWebSocket as any;

    try {
      const stream = webSocket<any>('ws://test-default', { codec: jsonWebSocketCodec });
      const iterator = stream[Symbol.asyncIterator]();
      const ws = MockWebSocket.instances.at(-1)!;

      setTimeout(() => {
        ws.triggerMessage({ ok: true });
        ws.triggerClose();
      }, 1);

      expect((await iterator.next()).value).toEqual({ ok: true });
    } finally {
      (globalThis as any).WebSocket = originalWebSocket;
    }
  });
});
