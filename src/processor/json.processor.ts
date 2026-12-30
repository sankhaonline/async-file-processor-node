import type { FileProcessingResult } from '../jobs/job.types';
import type { FileProcessor } from './file-processor';
import { isValidJsonRecord } from './json-record-validator';
import { Readable } from 'node:stream';
import { decodeUtf8 } from './utf8-stream';

class JsonStreamParser {
  private root: 'array' | 'object' | undefined;
  private phase:
    | 'leading'
    | 'object'
    | 'array-before'
    | 'array-value'
    | 'array-after'
    | 'done' = 'leading';
  private value = '';
  private containerDepth = 0;
  private inString = false;
  private escaped = false;
  private structuredValue = false;
  private totalRecords = 0;
  private validRecords = 0;
  private arrayHadValue = false;

  write(chunk: string): void {
    for (let index = 0; index < chunk.length; index++) {
      const character = chunk[index]!;
      if (this.phase === 'leading') {
        if (/\s/u.test(character)) continue;
        if (character === '[') {
          this.root = 'array';
          this.phase = 'array-before';
        } else if (character === '{') {
          this.root = 'object';
          this.startValue(character);
          this.phase = 'object';
        } else {
          throw new Error('JSON document must be an object or an array');
        }
        continue;
      }
      if (this.phase === 'object') {
        if (this.consumeValue(character)) {
          this.phase = 'done';
          this.finishValue();
        }
        continue;
      }
      if (this.phase === 'array-before') {
        if (/\s/u.test(character)) continue;
        if (character === ']' && !this.arrayHadValue) {
          this.phase = 'done';
        } else {
          this.startValue(character);
          this.phase = 'array-value';
          this.arrayHadValue = true;
          if (this.isValueComplete(character)) this.finishArrayValue();
        }
        continue;
      }
      if (this.phase === 'array-value') {
        if (this.isPrimitiveDelimiter(character)) {
          this.finishArrayValue();
          if (!/\s/u.test(character)) this.handleArrayDelimiter(character);
        } else if (this.consumeValue(character)) {
          this.finishArrayValue();
        }
        continue;
      }
      if (this.phase === 'array-after') {
        if (/\s/u.test(character)) continue;
        this.handleArrayDelimiter(character);
        continue;
      }
      if (/\S/u.test(character)) {
        throw new Error('Invalid JSON document');
      }
    }
  }

  result(): FileProcessingResult {
    if (this.phase === 'array-value') {
      this.finishArrayValue();
    }
    if (this.phase !== 'done' || !this.root) {
      throw new Error('Invalid JSON document');
    }
    return {
      fileType: 'JSON',
      metrics: {
        totalRecords: this.totalRecords,
        validRecords: this.validRecords,
        invalidRecords: this.totalRecords - this.validRecords,
      },
    };
  }

  private startValue(character: string): void {
    this.value = character;
    this.inString = character === '"';
    this.escaped = false;
    this.containerDepth = character === '{' || character === '[' ? 1 : 0;
    this.structuredValue =
      character === '"' || character === '{' || character === '[';
  }

  private consumeValue(character: string): boolean {
    this.value += character;
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
      } else if (character === '\\') {
        this.escaped = true;
      } else if (character === '"') {
        this.inString = false;
      }
      return this.structuredValue && this.containerDepth === 0;
    }
    if (character === '"') {
      this.inString = true;
    } else if (character === '{' || character === '[') {
      this.containerDepth++;
    } else if (character === '}' || character === ']') {
      this.containerDepth--;
    }
    return this.structuredValue && this.containerDepth === 0;
  }

  private isValueComplete(firstCharacter: string): boolean {
    return firstCharacter === '"'
      ? this.value.length > 1 && !this.inString
      : false;
  }

  private isPrimitiveDelimiter(character: string): boolean {
    return (
      this.containerDepth === 0 &&
      !this.inString &&
      (/\s/u.test(character) || character === ',' || character === ']')
    );
  }

  private finishArrayValue(): void {
    this.finishValue();
    this.phase = 'array-after';
  }

  private finishValue(): void {
    let record: unknown;
    try {
      record = JSON.parse(this.value);
    } catch (error) {
      throw new Error('Invalid JSON document', { cause: error });
    }
    this.totalRecords++;
    if (isValidJsonRecord(record)) this.validRecords++;
    this.value = '';
    this.containerDepth = 0;
    this.inString = false;
    this.escaped = false;
    this.structuredValue = false;
  }

  private handleArrayDelimiter(character: string): void {
    if (character === ',') {
      this.phase = 'array-before';
    } else if (character === ']') {
      this.phase = 'done';
    } else {
      throw new Error('Invalid JSON document');
    }
  }
}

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

  async processStream(input: Readable): Promise<FileProcessingResult> {
    const parser = new JsonStreamParser();
    for await (const chunk of decodeUtf8(input)) parser.write(chunk);
    return parser.result();
  }
}
