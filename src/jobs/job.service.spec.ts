import { NotFoundException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobRecord } from './job.types';
import type { DynamoJobRepository } from './dynamo-job.repository';
import { JobService } from './job.service';
import type { S3Client } from '@aws-sdk/client-s3';

const s3 = {} as S3Client;

function job(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    PK: 'JOB#job-1',
    SK: 'METADATA',
    jobId: 'job-1',
    fileName: 'input.txt',
    correlationId: 'corr-1',
    ownerId: 'owner-1',
    status: 'DONE',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    retryCount: 0,
    fileSizeBytes: 10,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('JobService', () => {
  it('does not disclose or reconcile jobs belonging to another user or no user', async () => {
    const findById = vi
      .fn()
      .mockResolvedValueOnce(job({ ownerId: 'owner-2' }))
      .mockResolvedValueOnce(job({ ownerId: undefined }));
    const service = new JobService(
      { findById } as unknown as DynamoJobRepository,
      s3,
    );
    await expect(service.getJob('job-1', 'owner-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.getJob('job-1', 'owner-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('reconciles an expired reservation during a status lookup', async () => {
    const reserved = job({
      status: 'PENDING',
      uploadReservationUntilEpochSeconds: 1,
    });
    const failed = job({ status: 'FAILED', errorMessage: 'Upload expired' });
    const findById = vi
      .fn()
      .mockResolvedValueOnce(reserved)
      .mockResolvedValueOnce(failed);
    const resolveExpiredUpload = vi.fn().mockResolvedValue(true);
    const service = new JobService(
      { findById, resolveExpiredUpload } as unknown as DynamoJobRepository,
      {
        send: vi.fn().mockRejectedValue({ $metadata: { httpStatusCode: 404 } }),
      } as unknown as S3Client,
    );
    await expect(service.getJob('job-1', 'owner-1')).resolves.toMatchObject({
      status: 'FAILED',
    });
    expect(resolveExpiredUpload).toHaveBeenCalledWith('job-1', 1, true, 0);
  });

  it('returns a parsed result and normalizes missing error messages', async () => {
    const findById = vi
      .fn()
      .mockResolvedValue(
        job({ resultJson: '{"wordCount":3}', status: 'DONE' }),
      );
    const service = new JobService(
      {
        findById,
      } as unknown as DynamoJobRepository,
      s3,
    );

    await expect(service.getJob('job-1', 'owner-1')).resolves.toEqual({
      jobId: 'job-1',
      status: 'DONE',
      result: { wordCount: 3 },
      errorMessage: null,
    });
  });

  it('maps absent jobs and malformed persisted results to errors', async () => {
    const findById = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(job({ resultJson: '{bad' }));
    const service = new JobService(
      {
        findById,
      } as unknown as DynamoJobRepository,
      s3,
    );

    await expect(service.getJob('missing', 'owner-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.getJob('job-1', 'owner-1')).rejects.toThrow(
      SyntaxError,
    );
  });

  it('fails and reloads an exhausted processing job without an active lease', async () => {
    vi.stubEnv('MAXIMUM_RETRIES', '2');
    const processing = job({
      status: 'PROCESSING',
      retryCount: 3,
      processingLeaseUntilEpochSeconds: undefined,
    });
    const failed = job({ status: 'FAILED', errorMessage: 'retries exhausted' });
    const findById = vi
      .fn()
      .mockResolvedValueOnce(processing)
      .mockResolvedValueOnce(failed);
    const failExpiredProcessing = vi.fn().mockResolvedValue(true);
    const service = new JobService(
      {
        findById,
        failExpiredProcessing,
      } as unknown as DynamoJobRepository,
      s3,
    );

    await expect(service.getJob('job-1', 'owner-1')).resolves.toMatchObject({
      status: 'FAILED',
      errorMessage: 'retries exhausted',
    });
    expect(failExpiredProcessing).toHaveBeenCalledWith(
      'job-1',
      expect.any(Number),
      3,
    );
    expect(findById).toHaveBeenCalledTimes(2);
  });

  it('does not expire jobs below the retry limit or with an active lease', async () => {
    vi.stubEnv('MAXIMUM_RETRIES', '2');
    const findById = vi
      .fn()
      .mockResolvedValueOnce(job({ status: 'PROCESSING', retryCount: 2 }))
      .mockResolvedValueOnce(
        job({
          status: 'PROCESSING',
          retryCount: 3,
          processingLeaseUntilEpochSeconds: Math.floor(Date.now() / 1000) + 60,
        }),
      );
    const failExpiredProcessing = vi.fn();
    const service = new JobService(
      {
        findById,
        failExpiredProcessing,
      } as unknown as DynamoJobRepository,
      s3,
    );

    await service.getJob('job-1', 'owner-1');
    await service.getJob('job-1', 'owner-1');

    expect(failExpiredProcessing).not.toHaveBeenCalled();
  });

  it('reports a job that disappears during expired-job recovery', async () => {
    vi.stubEnv('MAXIMUM_RETRIES', '1');
    const findById = vi
      .fn()
      .mockResolvedValueOnce(job({ status: 'PROCESSING', retryCount: 2 }))
      .mockResolvedValueOnce(undefined);
    const service = new JobService(
      {
        findById,
        failExpiredProcessing: vi.fn().mockResolvedValue(true),
      } as unknown as DynamoJobRepository,
      s3,
    );

    await expect(service.getJob('job-1', 'owner-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
