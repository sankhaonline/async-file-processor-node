import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Express } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import { UploadService } from './upload.service';
import type { JobRecord } from '../jobs/job.types';

type MockS3Command = PutObjectCommand | DeleteObjectCommand;

function mockS3Send() {
  return vi.fn<(command: MockS3Command) => Promise<{ VersionId?: string }>>();
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('UploadService', () => {
  it('rejects an idempotency key whose existing job has failed', async () => {
    const validate = vi.fn();
    const validator = { validate };
    const repository = {
      saveWithIdempotency: vi.fn().mockResolvedValue({
        jobId: 'job-failed',
        status: 'FAILED',
        correlationId: 'correlation-1',
      }),
    } as unknown as DynamoJobRepository;
    const send = mockS3Send();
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
    const validator = { validate };
    const repository = {} as DynamoJobRepository;
    const s3 = { send: mockS3Send() } as unknown as S3Client;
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

  it('saves and uploads a non-idempotent file', async () => {
    vi.stubEnv('APP_S3_BUCKET', 'test-uploads');
    const validate = vi.fn();
    const save = vi
      .fn<(job: JobRecord) => Promise<void>>()
      .mockResolvedValue(undefined);
    const send = mockS3Send().mockResolvedValue({ VersionId: 'version-1' });
    const service = new UploadService(
      { send } as unknown as S3Client,
      { save } as unknown as DynamoJobRepository,
      { validate },
    );
    const file = makeFile();

    await expect(
      service.upload(file, undefined, 'corr-1'),
    ).resolves.toMatchObject({
      status: 'PENDING',
      correlationId: 'corr-1',
    });

    expect(validate).toHaveBeenCalledWith(file);
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      fileName: 'sample.txt',
      correlationId: 'corr-1',
      status: 'PENDING',
      fileSizeBytes: file.size,
    });
    const putCommand = send.mock.calls[0]?.[0];
    expect(putCommand).toBeInstanceOf(PutObjectCommand);
    if (putCommand instanceof PutObjectCommand) {
      expect(putCommand.input.Bucket).toBe('test-uploads');
      expect(putCommand.input.Key).toMatch(/^[0-9a-f-]+\/sample\.txt$/);
      expect(putCommand.input.Body).toEqual(file.buffer);
      expect(putCommand.input.ContentType).toBe(file.mimetype);
    }
  });

  it('returns an existing non-failed idempotent job without uploading', async () => {
    const saveWithIdempotency = vi.fn().mockResolvedValue({
      jobId: 'existing-job',
      status: 'DONE',
      correlationId: 'existing-correlation',
    });
    const send = mockS3Send();
    const service = new UploadService(
      { send } as unknown as S3Client,
      { saveWithIdempotency } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );

    await expect(
      service.upload(makeFile(), 'retry-key', 'corr-new'),
    ).resolves.toEqual({
      jobId: 'existing-job',
      status: 'DONE',
      correlationId: 'existing-correlation',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('marks a persisted job failed when S3 upload fails', async () => {
    const markFailedAfterUploadError = vi.fn().mockResolvedValue(undefined);
    const send = mockS3Send().mockRejectedValue(new Error('S3 unavailable'));
    const service = new UploadService(
      { send } as unknown as S3Client,
      {
        save: vi.fn().mockResolvedValue(undefined),
        markFailedAfterUploadError,
      } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );

    await expect(
      service.upload(makeFile(), undefined, 'corr-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(markFailedAfterUploadError).toHaveBeenCalledWith(
      expect.any(String),
      'S3 unavailable',
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('removes an uploaded object if local event publishing fails', async () => {
    vi.stubEnv(
      'LOCAL_PROCESSING_EVENT_ENDPOINT',
      'http://localhost:9001/events',
    );
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const markFailedAfterUploadError = vi.fn().mockResolvedValue(undefined);
    const send = mockS3Send()
      .mockResolvedValueOnce({ VersionId: 'version-2' })
      .mockResolvedValueOnce({});
    const service = new UploadService(
      { send } as unknown as S3Client,
      {
        save: vi.fn().mockResolvedValue(undefined),
        markFailedAfterUploadError,
      } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );

    await expect(
      service.upload(makeFile(), undefined, 'corr-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:9001/events');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain('sample.txt');
    const deleteCommand = send.mock.calls[1]?.[0];
    expect(deleteCommand).toBeInstanceOf(DeleteObjectCommand);
    if (deleteCommand instanceof DeleteObjectCommand) {
      expect(deleteCommand.input.VersionId).toBe('version-2');
      expect(deleteCommand.input.Key).toMatch(/\/sample\.txt$/);
    }
    expect(markFailedAfterUploadError).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('HTTP 503'),
    );
  });

  it('does not mask the upload error when rollback operations fail', async () => {
    vi.stubEnv(
      'LOCAL_PROCESSING_EVENT_ENDPOINT',
      'http://localhost:9001/events',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500 }),
    );
    const send = mockS3Send()
      .mockResolvedValueOnce({ VersionId: 'version-3' })
      .mockRejectedValueOnce(new Error('delete denied'));
    const markFailedAfterUploadError = vi
      .fn()
      .mockRejectedValue(new Error('database unavailable'));
    const service = new UploadService(
      { send } as unknown as S3Client,
      {
        save: vi.fn().mockResolvedValue(undefined),
        markFailedAfterUploadError,
      } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );

    await expect(
      service.upload(makeFile(), undefined, 'corr-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(send).toHaveBeenCalledTimes(2);
    expect(markFailedAfterUploadError).toHaveBeenCalledOnce();
  });

  it('uses the retention override and rejects invalid retention configuration', async () => {
    vi.stubEnv('APP_RETENTION_DAYS', '7');
    const save = vi
      .fn<(job: JobRecord) => Promise<void>>()
      .mockResolvedValue(undefined);
    const service = new UploadService(
      { send: mockS3Send().mockResolvedValue({}) } as unknown as S3Client,
      { save } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );
    await service.upload(makeFile(), '  ', 'corr-1');
    expect(save.mock.calls[0]?.[0].expiresAtEpochSeconds).toBeTypeOf('number');

    vi.stubEnv('APP_RETENTION_DAYS', '0');
    const invalidService = new UploadService(
      { send: mockS3Send() } as unknown as S3Client,
      { save: vi.fn() } as unknown as DynamoJobRepository,
      { validate: vi.fn() },
    );
    await expect(
      invalidService.upload(makeFile(), undefined, 'corr-1'),
    ).rejects.toThrow('APP_RETENTION_DAYS must be a positive integer');
  });
});

function makeFile(): Express.Multer.File {
  const buffer = Buffer.from('sample', 'utf8');
  return {
    fieldname: 'file',
    originalname: 'sample.txt',
    encoding: '7bit',
    mimetype: 'text/plain',
    size: buffer.length,
    destination: '',
    filename: 'sample.txt',
    path: '',
    buffer,
    stream: undefined as never,
  };
}
