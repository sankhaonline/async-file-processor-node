import { describe, expect, it } from 'vitest';
import { JsonLinesProcessor } from './json-lines.processor';
import { Readable } from 'node:stream';

describe('JsonLinesProcessor', () => {
  it('streams UTF-8 and line endings split across chunks', async () => {
    const processor = new JsonLinesProcessor();
    const input = '{"id":1,"name":"é"}\r\n\nbad\r{"id":2,"name":"B"}\r';
    const bytes = Buffer.from(input);
    const chunks = [...bytes].map((byte) => Buffer.from([byte]));
    await expect(
      processor.processStream(Readable.from(chunks)),
    ).resolves.toEqual(processor.process(input));
  });

  it('rejects invalid UTF-8 while reading lines', async () => {
    await expect(
      new JsonLinesProcessor().processStream(
        Readable.from([Buffer.from([0xff])]),
      ),
    ).rejects.toThrow();
  });

  it('counts malformed records and does not add a trailing empty line', () => {
    expect(
      new JsonLinesProcessor().process(
        '{"id":1,"name":"Ada"}\nnot-json\n{"id":2,"name":"Lin"}\n',
      ),
    ).toEqual({
      fileType: 'JSONL',
      metrics: { totalRecords: 3, validRecords: 2, invalidRecords: 1 },
    });
  });

  it('counts blank records between line endings as invalid', () => {
    expect(new JsonLinesProcessor().process('\n')).toEqual({
      fileType: 'JSONL',
      metrics: { totalRecords: 1, validRecords: 0, invalidRecords: 1 },
    });
  });
});
