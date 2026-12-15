import { describe, expect, it } from 'vitest';
import { JsonProcessor } from './json.processor';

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
});
