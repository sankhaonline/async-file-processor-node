import type { FileProcessingResult } from '../jobs/job.types';
import type { Readable } from 'node:stream';

export interface FileProcessor {
  process(content: string): FileProcessingResult;
  processStream?(input: Readable): Promise<FileProcessingResult>;
}
