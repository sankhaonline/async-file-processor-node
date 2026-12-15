import { describe, expect, it } from 'vitest';
import { CsvProcessor } from './csv.processor';

describe('CsvProcessor', () => {
  it('aggregates finite amounts and counts invalid or inconsistent rows', () => {
    const result = new CsvProcessor().process(
      'name,amount\nfirst,10\nsecond,2.5\nbad,NaN\nshort\n',
    );

    expect(result).toEqual({
      fileType: 'CSV',
      metrics: {
        rowCount: 4,
        validRows: 2,
        invalidRows: 2,
        sum: 12.5,
        average: 6.25,
      },
    });
  });

  it('fails malformed CSV rather than returning a partial result', () => {
    expect(() => new CsvProcessor().process('"unterminated')).toThrow(
      'CSV processing failed',
    );
  });
});
