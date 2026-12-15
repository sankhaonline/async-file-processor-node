import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { isValidJsonRecord } from './json-record-validator';

export class JsonLinesProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    const lines = content.split(/\r\n|\r|\n/);
    if (lines.at(-1) === '' && /(?:\r\n|\r|\n)$/.test(content)) {
      lines.pop();
    }
    if (content.length === 0) {
      lines.length = 0;
    }

    let validRecords = 0;
    let invalidRecords = 0;
    for (const line of lines) {
      try {
        if (isValidJsonRecord(JSON.parse(line))) {
          validRecords++;
        } else {
          invalidRecords++;
        }
      } catch {
        invalidRecords++;
      }
    }

    return {
      fileType: 'JSONL',
      metrics: {
        totalRecords: lines.length,
        validRecords,
        invalidRecords,
      },
    };
  }
}
