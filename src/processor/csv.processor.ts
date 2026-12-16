import { parse } from 'csv-parse/sync';
import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';

const DECIMAL_NUMBER_PATTERN =
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export class CsvProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    let rows: string[][];
    try {
      rows = parse(content, {
        skip_empty_lines: true,
        relax_column_count: true,
        bom: false,
      });
    } catch (error) {
      throw new Error('CSV processing failed', { cause: error });
    }

    const header = rows.shift();
    const amountIndex = header?.indexOf('amount') ?? -1;
    let validRows = 0;
    let invalidRows = 0;
    let sum = 0;

    for (const row of rows) {
      if (!header || row.length !== header.length || amountIndex < 0) {
        invalidRows++;
        continue;
      }
      const rawAmount = row[amountIndex]?.trim() ?? '';
      if (!DECIMAL_NUMBER_PATTERN.test(rawAmount)) {
        invalidRows++;
        continue;
      }
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount)) {
        invalidRows++;
        continue;
      }
      sum += amount;
      validRows++;
    }

    return {
      fileType: 'CSV',
      metrics: {
        rowCount: rows.length,
        validRows,
        invalidRows,
        sum,
        average: validRows === 0 ? 0 : sum / validRows,
      },
    };
  }
}
