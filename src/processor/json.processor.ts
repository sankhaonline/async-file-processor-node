import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { isValidJsonRecord } from './json-record-validator';

export class JsonProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    let root: unknown;
    try {
      root = JSON.parse(content);
    } catch (error) {
      throw new Error('Invalid JSON document', { cause: error });
    }

    if (Array.isArray(root)) {
      const validRecords = root.filter(isValidJsonRecord).length;
      return {
        fileType: 'JSON',
        metrics: {
          totalRecords: root.length,
          validRecords,
          invalidRecords: root.length - validRecords,
        },
      };
    }
    if (typeof root !== 'object' || root === null) {
      throw new Error('JSON document must be an object or an array');
    }

    const valid = isValidJsonRecord(root) ? 1 : 0;
    return {
      fileType: 'JSON',
      metrics: {
        totalRecords: 1,
        validRecords: valid,
        invalidRecords: 1 - valid,
      },
    };
  }
}
