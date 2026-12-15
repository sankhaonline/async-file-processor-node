import { describe, expect, it } from 'vitest';
import { JsonLinesProcessor } from './json-lines.processor';

describe('JsonLinesProcessor', () => {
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
