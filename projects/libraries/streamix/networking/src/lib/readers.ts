export type ParserFunction<T = unknown> = (response: Response) => AsyncIterable<T>;

function bodyError(response: Response): Error {
  return new Error(`Response body for ${response.url || 'unknown'} is not readable`);
}

/** Streams raw response-body bytes. */
export async function* responseBytes(response: Response): AsyncIterable<Uint8Array> {
  if (!response.body) throw bodyError(response);

  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    // Cancel rather than merely release: when the consumer stops early
    // (return/throw propagation), cancel() stops the underlying download
    // instead of leaving it running to completion in the background.
    try {
      await reader.cancel();
    } catch {
      // Body already fully read or already errored.
    }
  }
}

/** Incrementally decodes byte chunks without splitting multi-byte characters. */
export async function* decodeText(
  source: AsyncIterable<Uint8Array>,
  encoding = 'utf-8',
): AsyncIterable<string> {
  const decoder = new TextDecoder(encoding);

  for await (const chunk of source) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }

  const tail = decoder.decode();
  if (tail) yield tail;
}

/** Frames arbitrary text chunks into lines and emits the final unterminated line. */
export async function* splitLines(source: AsyncIterable<string>): AsyncIterable<string> {
  let buffered = '';

  for await (const chunk of source) {
    buffered += chunk;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? '';
    for (const line of lines) yield line;
  }

  if (buffered) yield buffered;
}

export const readStatus: ParserFunction<{
  status: number;
  statusText: string;
  headers: Record<string, string>;
}> = async function* (response) {
  yield {
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers.entries()),
  };
};

export const readJson = async function* <T = unknown>(
  response: Response,
): AsyncIterable<T> {
  yield (await response.json()) as T;
};

export const readText: ParserFunction<string> = async function* (response) {
  yield await response.text();
};

export const readArrayBuffer: ParserFunction<ArrayBuffer> = async function* (response) {
  yield await response.arrayBuffer();
};

export const readBlob: ParserFunction<Blob> = async function* (response) {
  yield await response.blob();
};
