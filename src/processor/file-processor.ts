import type { FileProcessingResult } from '../jobs/job.types';

export interface FileProcessor {
  process(content: string): FileProcessingResult;
}
