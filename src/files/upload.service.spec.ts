import { BadRequestException, ConflictException } from '@nestjs/common';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Express } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import { UploadService } from './upload.service';
import type { FileValidationService } from './file-validation.service';

describe('UploadService', () => {
  it('rejects an idempotency key whose existing job has failed', async () => {
    const validate = vi.fn();
    const validator = { validate } as unknown as FileValidationService;
    const repository = {
      saveWithIdempotency: vi.fn().mockResolvedValue({
        jobId: 'job-failed',
        status: 'FAILED',
        correlationId: 'correlation-1',
      }),
    } as unknown as DynamoJobRepository;
    const send = vi.fn();
    const s3 = { send } as unknown as S3Client;
    const service = new UploadService(s3, repository, validator);
    const file = {
      originalname: 'sample.txt',
      buffer: Buffer.from('sample'),
      size: 6,
      mimetype: 'text/plain',
    } as Express.Multer.File;

    await expect(
      service.upload(file, 'upload-key', 'correlation-1'),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects idempotency keys longer than 200 characters', async () => {
    const validate = vi.fn();
    const validator = { validate } as unknown as FileValidationService;
    const repository = {} as DynamoJobRepository;
    const s3 = { send: vi.fn() } as unknown as S3Client;
    const service = new UploadService(s3, repository, validator);
    const file = {
      originalname: 'sample.txt',
      buffer: Buffer.from('sample'),
      size: 6,
      mimetype: 'text/plain',
    } as Express.Multer.File;

    await expect(
      service.upload(file, 'x'.repeat(201), 'correlation-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(validate).toHaveBeenCalledWith(file);
  });
});
