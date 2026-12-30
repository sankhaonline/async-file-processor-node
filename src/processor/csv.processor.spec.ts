import { describe, expect, it } from 'vitest';
import { CsvProcessor } from './csv.processor';
import { Readable } from 'node:stream';

describe('CsvProcessor', () => {
  it('streams chunks and preserves exact sums when precision increases', async () => {
    const processor = new CsvProcessor();
    const content = 'name,amount\n"café",1e30\nsecond,-1e30\nthird,0.0001\n';
    const bytes = Buffer.from(content);
    const split = bytes.indexOf(Buffer.from('é')) + 1;
    const input = Readable.from([
      bytes.subarray(0, split),
      bytes.subarray(split),
    ]);

    expect(await processor.processStream(input)).toEqual(
      processor.process(content),
    );
    expect(processor.process(content).metrics.sum).toBe('0.0001');
  });

  it('accumulates many streamed rows without collecting their amounts', async () => {
    function* rows(): Generator<Buffer> {
      yield Buffer.from('amount\n');
      for (let index = 0; index < 1000; index++) {
        yield Buffer.from('0.1\n'.repeat(100));
      }
    }

    const result = await new CsvProcessor().processStream(
      Readable.from(rows()),
    );
    expect(result.metrics).toMatchObject({
      rowCount: 100_000,
      validRows: 100_000,
      sum: '10000',
      average: '0.1',
    });
  });

  it('rejects malformed UTF-8 and source errors in streams', async () => {
    const processor = new CsvProcessor();
    await expect(
      processor.processStream(Readable.from([Buffer.from('"unterminated')])),
    ).rejects.toThrow('CSV processing failed');
    await expect(
      processor.processStream(Readable.from([Buffer.from([0xff])])),
    ).rejects.toThrow('CSV processing failed');
    const failing = new Readable({
      read() {
        this.destroy(new Error('read failed'));
      },
    });
    await expect(processor.processStream(failing)).rejects.toThrow(
      'CSV processing failed',
    );
  });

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
        sum: '12.5',
        average: '6.25',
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
      sum: '15',
      average: '15',
    });
  });

  it('preserves decimal precision and finite inputs whose sum exceeds number range', () => {
    const processor = new CsvProcessor();
    expect(processor.process('amount\n0.1\n0.2\n').metrics).toMatchObject({
      sum: '0.3',
      average: '0.15',
    });
    const huge = processor.process('amount\n1e308\n1e308\n');
    expect(huge.metrics.sum).toBe(`2${'0'.repeat(308)}`);
    expect(huge.metrics.average).toBe(`1${'0'.repeat(308)}`);
  });

  it('rounds repeating averages to 34 significant digits', () => {
    expect(
      new CsvProcessor().process('amount\n1\n0\n0\n').metrics.average,
    ).toBe('0.3333333333333333333333333333333333');
  });
});
