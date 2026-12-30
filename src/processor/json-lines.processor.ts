import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { isValidJsonRecord } from './json-record-validator';
import { Readable } from 'node:stream';
import { decodeUtf8 } from './utf8-stream';

class JsonLinesAccumulator {
  private totalRecords = 0;
  private validRecords = 0;
  private invalidRecords = 0;

  add(line: string): void {
    this.totalRecords++;
    try {
      if (isValidJsonRecord(JSON.parse(line))) {
        this.validRecords++;
      } else {
        this.invalidRecords++;
      }
    } catch {
      this.invalidRecords++;
    }
  }

  result(): FileProcessingResult {
    return {
      fileType: 'JSONL',
      metrics: {
        totalRecords: this.totalRecords,
        validRecords: this.validRecords,
        invalidRecords: this.invalidRecords,
      },
    };
  }
}

export class JsonLinesProcessor implements FileProcessor {
  process(content: string): FileProcessingResult {
    const lines = content.split(/\r\n|\r|\n/);
    if (lines.at(-1) === '' && /(?:\r\n|\r|\n)$/.test(content)) {
      lines.pop();
    }
    if (content.length === 0) {
      lines.length = 0;
    }

    const accumulator = new JsonLinesAccumulator();
    for (const line of lines) {
      accumulator.add(line);
    }
    return accumulator.result();
  }

  async processStream(input: Readable): Promise<FileProcessingResult> {
    const accumulator = new JsonLinesAccumulator();
    let remaining = '';
    let scanFrom = 0;
    for await (const chunk of decodeUtf8(input)) {
      remaining += chunk;
      let start = 0;
      let index = scanFrom;
      for (; index < remaining.length; index++) {
        const character = remaining[index];
        if (character !== '\r' && character !== '\n') continue;
        if (character === '\r' && index === remaining.length - 1) break;
        accumulator.add(remaining.slice(start, index));
        if (character === '\r' && remaining[index + 1] === '\n') index++;
        start = index + 1;
      }
      remaining = remaining.slice(start);
      scanFrom = index - start;
    }
    if (remaining.endsWith('\r')) {
      accumulator.add(remaining.slice(0, -1));
    } else if (remaining.length > 0) {
      accumulator.add(remaining);
    }
    return accumulator.result();
  }
}
