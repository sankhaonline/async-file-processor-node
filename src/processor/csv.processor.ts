import { parse } from 'csv-parse';
import { parse as parseSync } from 'csv-parse/sync';
import Decimal from 'decimal.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { decodeUtf8 } from './utf8-stream';

const DECIMAL_NUMBER_PATTERN =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const CSV_OPTIONS = {
  skip_empty_lines: true,
  relax_column_count: true,
  bom: false,
};

class CsvAccumulator {
  private readonly ExactDecimal = Decimal.clone({
    precision: 34,
    rounding: Decimal.ROUND_HALF_EVEN,
  });
  private sum = new this.ExactDecimal(0);
  private header?: string[];
  private amountIndex = -1;
  private rowCount = 0;
  private validRows = 0;
  private invalidRows = 0;
  private integerDigits = 1;
  private fractionalDigits = 0;

  add(row: string[]): void {
    if (!this.header) {
      this.header = row;
      this.amountIndex = row.indexOf('amount');
      return;
    }

    this.rowCount++;
    if (row.length !== this.header.length || this.amountIndex < 0) {
      this.invalidRows++;
      return;
    }
    const rawAmount = row[this.amountIndex]?.trim() ?? '';
    const amount = Number(rawAmount);
    if (!DECIMAL_NUMBER_PATTERN.test(rawAmount) || !Number.isFinite(amount)) {
      this.invalidRows++;
      return;
    }

    const decimal = new this.ExactDecimal(amount === 0 ? 0 : rawAmount);
    this.integerDigits = Math.max(this.integerDigits, decimal.e + 1);
    this.fractionalDigits = Math.max(
      this.fractionalDigits,
      decimal.decimalPlaces(),
    );
    this.validRows++;
    this.ExactDecimal.set({
      precision: Math.max(
        34,
        this.integerDigits +
          this.fractionalDigits +
          Math.ceil(Math.log10(this.validRows + 1)) +
          1,
      ),
    });
    this.sum = this.sum.plus(decimal);
  }

  result(): FileProcessingResult {
    const AverageDecimal = Decimal.clone({
      precision: 34,
      rounding: Decimal.ROUND_HALF_EVEN,
    });
    const average =
      this.validRows === 0
        ? new AverageDecimal(0)
        : new AverageDecimal(this.sum.toString()).div(this.validRows);
    return {
      fileType: 'CSV',
      metrics: {
        rowCount: this.rowCount,
        validRows: this.validRows,
        invalidRows: this.invalidRows,
        sum: this.sum.toFixed(),
        average: average.toFixed(),
      },
    };
  }
}

export class CsvProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    let rows: string[][];
    try {
      rows = parseSync(content, CSV_OPTIONS);
    } catch (error) {
      throw new Error('CSV processing failed', { cause: error });
    }
    const accumulator = new CsvAccumulator();
    for (const row of rows) {
      accumulator.add(row);
    }
    return accumulator.result();
  }

  async processStream(input: Readable): Promise<FileProcessingResult> {
    const parser = parse(CSV_OPTIONS);
    const completion = pipeline(Readable.from(decodeUtf8(input)), parser).then(
      () => undefined,
      (error: unknown) => error,
    );
    const accumulator = new CsvAccumulator();
    try {
      for await (const value of parser as AsyncIterable<unknown>) {
        if (
          !Array.isArray(value) ||
          !value.every((column: unknown) => typeof column === 'string')
        ) {
          throw new Error('CSV parser returned an invalid row');
        }
        accumulator.add(value);
      }
      const error = await completion;
      if (error !== undefined) {
        throw error instanceof Error
          ? error
          : new Error('CSV stream failed', { cause: error });
      }
      return accumulator.result();
    } catch (error) {
      await completion;
      throw new Error('CSV processing failed', { cause: error });
    }
  }
}
