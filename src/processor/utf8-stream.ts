import { Readable } from 'node:stream';

export async function* decodeUtf8(input: Readable): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for await (const value of input as AsyncIterable<unknown>) {
    if (!(value instanceof Uint8Array)) {
      throw new Error('File stream did not contain bytes');
    }
    yield decoder.decode(value, { stream: true });
  }
  yield decoder.decode();
}
