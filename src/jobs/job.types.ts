export const JOB_STATUSES = [
  'PENDING',
  'PROCESSING',
  'DONE',
  'FAILED',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];
export type ProcessingClaimResult = 'CLAIMED' | 'IN_PROGRESS' | 'TERMINAL';

export interface JobRecord {
  PK: string;
  SK: 'METADATA';
  jobId: string;
  fileName: string;
  correlationId: string;
  idempotencyKey?: string;
  status: JobStatus;
  errorMessage?: string;
  resultJson?: string;
  createdAt: string;
  updatedAt: string;
  retryCount: number;
  fileSizeBytes: number;
  processingLeaseUntilEpochSeconds?: number;
  expiresAtEpochSeconds?: number;
}

export interface FileProcessingResult {
  fileType: 'CSV' | 'JSON' | 'JSONL' | 'TEXT';
  metrics: Record<string, number | Record<string, number>>;
}
