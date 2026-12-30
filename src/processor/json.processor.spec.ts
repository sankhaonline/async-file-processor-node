import { describe, expect, it } from 'vitest';
import { JsonProcessor } from './json.processor';
import { Readable } from 'node:stream';

describe('JsonProcessor', () => {
  it('counts valid and invalid objects in a document array', () => {
    expect(
      new JsonProcessor().process(
        '[{"id":1,"name":"Ada"},{"id":"2","name":"Lin"}]',
      ),
    ).toEqual({
      fileType: 'JSON',
      metrics: { totalRecords: 2, validRecords: 1, invalidRecords: 1 },
    });
  });

  it('rejects primitive JSON documents and trailing data', () => {
    expect(() => new JsonProcessor().process('42')).toThrow(
      'JSON document must be an object or an array',
    );
    expect(() => new JsonProcessor().process('{}{}')).toThrow(
      'Invalid JSON document',
    );
  });

  it('streams a large JSON array split inside values and strings', async () => {
    const chunks = ['[{"id":1,', '"name":"A', 'da"}, {"id":"2","name":"Lin"}]'];
    await expect(
      new JsonProcessor().processStream(
        Readable.from(chunks.map((chunk) => Buffer.from(chunk))),
      ),
    ).resolves.toEqual({
      fileType: 'JSON',
      metrics: { totalRecords: 2, validRecords: 1, invalidRecords: 1 },
    });
  });

  it('accepts whitespace between primitive array values and delimiters', async () => {
    const content = '[ {"id":1,"name":"A"} ,  true \n, {"id":2,"name":"B"} ]';
    await expect(
      new JsonProcessor().processStream(Readable.from([Buffer.from(content)])),
    ).resolves.toMatchObject({
      metrics: { totalRecords: 3, validRecords: 2, invalidRecords: 1 },
    });
  });
});
