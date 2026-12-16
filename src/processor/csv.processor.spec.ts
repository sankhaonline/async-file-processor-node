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

  it('accepts decimal notation only for amount fields', () => {
    const result = new CsvProcessor().process('amount\n0x10\n0x1.0p4\n1.5e1\n');

    expect(result.metrics).toEqual({
      rowCount: 3,
      validRows: 1,
      invalidRows: 2,
      sum: 15,
      average: 15,
    });
  });
});
