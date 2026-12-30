import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DynamoJobRepository } from './dynamo-job.repository';
import { UploadReservation } from './upload-reservation';
import type { JobRecord } from './job.types';

function pending(): JobRecord {
  return {
    PK: 'JOB#job-1',
    SK: 'METADATA',
    jobId: 'job-1',
    fileName: 'input.txt',
    correlationId: 'corr',
    status: 'PENDING',
    createdAt: '',
    updatedAt: '',
    retryCount: 0,
    fileSizeBytes: 1,
    uploadReservationUntilEpochSeconds: 1,
  };
}

describe('UploadReservation', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('replays a local event after recovering an uploaded object', async () => {
    vi.stubEnv(
      'LOCAL_PROCESSING_EVENT_ENDPOINT',
      'http://localhost:9001/events',
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetch);
    const resolveExpiredUpload = vi.fn().mockResolvedValue(true);
    const current = {
      ...pending(),
      uploadReservationUntilEpochSeconds: undefined,
    };
    const reservation = new UploadReservation(
      {
        resolveExpiredUpload,
        findById: vi.fn().mockResolvedValue(current),
      } as unknown as DynamoJobRepository,
      { send: vi.fn().mockResolvedValue({}) } as unknown as S3Client,
    );
    await reservation.reconcile(pending());
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]?.body).toContain('job-1%2Finput.txt');
    expect(resolveExpiredUpload).toHaveBeenCalledWith('job-1', 1, false, 0);
  });

  it('keeps the reservation if local event replay fails', async () => {
    vi.stubEnv(
      'LOCAL_PROCESSING_EVENT_ENDPOINT',
      'http://localhost:9001/events',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 503 }),
    );
    const resolveExpiredUpload = vi.fn();
    const reservation = new UploadReservation(
      { resolveExpiredUpload } as unknown as DynamoJobRepository,
      { send: vi.fn().mockResolvedValue({}) } as unknown as S3Client,
    );
    await expect(reservation.reconcile(pending())).rejects.toThrow('HTTP 503');
    expect(resolveExpiredUpload).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'reconciles an expired reservation when missing=%s',
    async (missing) => {
      const job = pending();
      const current = {
        ...job,
        status: missing ? 'FAILED' : 'PENDING',
        uploadReservationUntilEpochSeconds: undefined,
      };
      const resolveExpiredUpload = vi.fn().mockResolvedValue(true);
      const findById = vi.fn().mockResolvedValue(current);
      const send = missing
        ? vi.fn().mockRejectedValue({ $metadata: { httpStatusCode: 404 } })
        : vi.fn().mockResolvedValue({});
      const reservation = new UploadReservation(
        { resolveExpiredUpload, findById } as unknown as DynamoJobRepository,
        { send } as unknown as S3Client,
      );
      await expect(reservation.reconcile(job)).resolves.toBe(current);
      expect(send.mock.calls[0][0]).toBeInstanceOf(HeadObjectCommand);
      expect(resolveExpiredUpload).toHaveBeenCalledWith('job-1', 1, missing, 0);
    },
  );

  it('does not treat access errors as missing objects', async () => {
    const error = { $metadata: { httpStatusCode: 403 } };
    const resolveExpiredUpload = vi.fn();
    const reservation = new UploadReservation(
      { resolveExpiredUpload } as unknown as DynamoJobRepository,
      { send: vi.fn().mockRejectedValue(error) } as unknown as S3Client,
    );
    await expect(reservation.reconcile(pending())).rejects.toBe(error);
    expect(resolveExpiredUpload).not.toHaveBeenCalled();
  });

  it('reloads a job when processing wins the reconciliation race', async () => {
    const processing = { ...pending(), status: 'PROCESSING' };
    const resolveExpiredUpload = vi.fn().mockResolvedValue(false);
    const reservation = new UploadReservation(
      {
        resolveExpiredUpload,
        findById: vi.fn().mockResolvedValue(processing),
      } as unknown as DynamoJobRepository,
      {
        send: vi.fn().mockRejectedValue({ $metadata: { httpStatusCode: 404 } }),
      } as unknown as S3Client,
    );
    await expect(reservation.reconcile(pending())).resolves.toBe(processing);
  });
});
