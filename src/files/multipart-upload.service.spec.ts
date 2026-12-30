import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { NotFoundException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import type { JobRecord } from '../jobs/job.types';
import { MultipartUploadService } from './multipart-upload.service';

const presigner = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: presigner }));

afterEach(() => {
  vi.unstubAllEnvs();
  presigner.mockReset();
});

describe('MultipartUploadService', () => {
  it('creates an owner-scoped reservation and S3 multipart session', async () => {
    const send = vi.fn().mockResolvedValue({ UploadId: 'upload-1' });
    const attachMultipartUpload = vi.fn().mockResolvedValue(true);
    const repository = {
      saveWithIdempotency: vi.fn().mockResolvedValue(undefined),
      attachMultipartUpload,
    } as unknown as DynamoJobRepository;
    const validateMetadata = vi.fn();
    const service = new MultipartUploadService(
      { send } as unknown as S3Client,
      repository,
      { validateMetadata } as never,
    );

    await expect(
      service.initiate(
        {
          fileName: 'input.csv',
          fileSizeBytes: 10 * 1024 * 1024,
          contentType: 'text/csv',
        },
        'same-key',
        'corr-1',
        'owner-1',
      ),
    ).resolves.toMatchObject({
      status: 'PENDING',
      correlationId: 'corr-1',
      partSizeBytes: 16 * 1024 * 1024,
      totalParts: 1,
    });

    expect(validateMetadata).toHaveBeenCalledWith(
      'input.csv',
      10 * 1024 * 1024,
      'text/csv',
      1024 * 1024 * 1024,
      9 * 1024 * 1024,
    );
    const create: unknown = send.mock.calls[0]?.[0];
    expect(create).toBeInstanceOf(CreateMultipartUploadCommand);
    expect(attachMultipartUpload).toHaveBeenCalledWith(
      expect.any(String),
      'upload-1',
      16 * 1024 * 1024,
      expect.any(Number),
    );
  });

  it('signs only valid owned part numbers', async () => {
    const repository = {
      findById: vi.fn().mockResolvedValue(activeJob()),
    } as unknown as DynamoJobRepository;
    presigner.mockImplementation(
      (_client: unknown, command: UploadPartCommand) =>
        `https://upload/${command.input.PartNumber}`,
    );
    const service = new MultipartUploadService(
      { send: vi.fn() } as unknown as S3Client,
      repository,
      { validateMetadata: vi.fn() } as never,
    );

    await expect(
      service.signParts('job-1', [1, 2], 'owner-1'),
    ).resolves.toEqual({
      jobId: 'job-1',
      expiresInSeconds: 900,
      parts: [
        { partNumber: 1, url: 'https://upload/1' },
        { partNumber: 2, url: 'https://upload/2' },
      ],
    });
    await expect(service.signParts('job-1', [65], 'owner-1')).rejects.toThrow(
      'Part number is outside the upload range',
    );
    await expect(service.signParts('job-1', [1], 'owner-2')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('coordinates completion with the stored object version', async () => {
    const send = vi
      .fn()
      .mockResolvedValue({ VersionId: 'version-9', ETag: '"complete"' });
    const completeMultipartUpload = vi.fn().mockResolvedValue(true);
    const service = new MultipartUploadService(
      { send } as unknown as S3Client,
      {
        findById: vi
          .fn()
          .mockResolvedValue(activeJob({ multipartTotalParts: 2 })),
        completeMultipartUpload,
      } as unknown as DynamoJobRepository,
      { validateMetadata: vi.fn() } as never,
    );

    await expect(
      service.complete(
        'job-1',
        [
          { partNumber: 1, eTag: 'one' },
          { partNumber: 2, eTag: 'two' },
        ],
        'owner-1',
      ),
    ).resolves.toMatchObject({ jobId: 'job-1', status: 'PENDING' });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(
      CompleteMultipartUploadCommand,
    );
    expect(completeMultipartUpload).toHaveBeenCalledWith(
      'job-1',
      'upload-1',
      'version-9',
      expect.any(Number),
    );
  });

  it('aborts an active owned multipart session', async () => {
    const send = vi.fn().mockResolvedValue({});
    const abortMultipartUpload = vi.fn().mockResolvedValue(true);
    const service = new MultipartUploadService(
      { send } as unknown as S3Client,
      {
        findById: vi.fn().mockResolvedValue(activeJob()),
        abortMultipartUpload,
      } as unknown as DynamoJobRepository,
      { validateMetadata: vi.fn() } as never,
    );

    await service.abort('job-1', 'owner-1');
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(AbortMultipartUploadCommand);
    expect(abortMultipartUpload).toHaveBeenCalledWith(
      'job-1',
      'upload-1',
      expect.any(Number),
    );
  });
});

function activeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    PK: 'JOB#job-1',
    SK: 'METADATA',
    jobId: 'job-1',
    fileName: 'input.csv',
    correlationId: 'corr-1',
    ownerId: 'owner-1',
    status: 'PENDING',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    retryCount: 0,
    fileSizeBytes: 1024 * 1024 * 1024,
    uploadReservationUntilEpochSeconds: Math.floor(Date.now() / 1000) + 300,
    uploadMode: 'MULTIPART',
    multipartUploadId: 'upload-1',
    multipartPartSizeBytes: 16 * 1024 * 1024,
    multipartTotalParts: 64,
    ...overrides,
  };
}
