import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  repository: {
    findById: vi.fn(),
    claimForProcessing: vi.fn(),
    markDone: vi.fn(),
    recordProcessingFailure: vi.fn(),
  },
  s3Send: vi.fn(),
}));

vi.mock('../aws/client-factory', () => ({
  createDynamoDocumentClient: vi.fn(() => ({ send: vi.fn() })),
  createS3Client: vi.fn(() => ({ send: state.s3Send })),
}));

vi.mock('../jobs/dynamo-job.repository', () => ({
  DynamoJobRepository: vi.fn(function () {
    return state.repository;
  }),
}));

import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { handler } from './processor';
import { Readable } from 'node:stream';

function eventFor(...keys: string[]) {
  return {
    Records: keys.map((key) => ({
      s3: { bucket: { name: 'uploads' }, object: { key } },
    })),
  };
}

function setSuccessfulObject(content = 'sample') {
  state.s3Send
    .mockResolvedValueOnce({ ContentLength: Buffer.byteLength(content) })
    .mockResolvedValueOnce({
      Body: {
        transformToByteArray: () =>
          Promise.resolve(Buffer.from(content, 'utf8')),
      },
    });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  state.repository.findById.mockResolvedValue({
    jobId: 'job-1',
    correlationId: 'corr-1',
    fileSizeBytes: 6,
  });
  state.repository.claimForProcessing.mockResolvedValue('CLAIMED');
  state.repository.markDone.mockResolvedValue(undefined);
  state.repository.recordProcessingFailure.mockResolvedValue(undefined);
});

describe('S3 processor handler', () => {
  it('streams CSV object data and records the result', async () => {
    const content = 'amount\n1\n2\n';
    state.repository.findById.mockResolvedValue({
      jobId: 'job-1',
      correlationId: 'corr-1',
      fileSizeBytes: Buffer.byteLength(content),
    });
    state.s3Send
      .mockResolvedValueOnce({ ContentLength: Buffer.byteLength(content) })
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.from(content)]) });

    await expect(handler(eventFor('job-1/file.csv'))).resolves.toBeUndefined();
    const result: unknown = state.repository.markDone.mock.calls[0]?.[1];
    expect(result).toMatchObject({ fileType: 'CSV', metrics: { sum: '3' } });
  });

  it('streams JSON Lines object data and records the result', async () => {
    const content = '{"id":1,"name":"A"}\ninvalid\n';
    state.repository.findById.mockResolvedValue({
      jobId: 'job-1',
      correlationId: 'corr-1',
      fileSizeBytes: Buffer.byteLength(content),
    });
    state.s3Send
      .mockResolvedValueOnce({ ContentLength: Buffer.byteLength(content) })
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.from(content)]) });

    await expect(
      handler(eventFor('job-1/file.jsonl')),
    ).resolves.toBeUndefined();
    const result: unknown = state.repository.markDone.mock.calls[0]?.[1];
    expect(result).toMatchObject({
      fileType: 'JSONL',
      metrics: { validRecords: 1, invalidRecords: 1 },
    });
  });

  it('ignores absent and empty event records', async () => {
    await expect(handler({})).resolves.toBeUndefined();
    await expect(handler({ records: [] })).resolves.toBeUndefined();
    expect(state.repository.findById).not.toHaveBeenCalled();
  });

  it('coordinates processing with the completed object version', async () => {
    const content = 'sample';
    state.repository.findById.mockResolvedValue({
      jobId: 'job-1',
      fileName: 'sample.txt',
      correlationId: 'corr-1',
      fileSizeBytes: Buffer.byteLength(content),
      objectVersionId: 'version-2',
    });
    state.s3Send
      .mockResolvedValueOnce({
        ContentLength: Buffer.byteLength(content),
        VersionId: 'version-2',
      })
      .mockResolvedValueOnce({
        Body: {
          transformToByteArray: () =>
            Promise.resolve(Buffer.from(content, 'utf8')),
        },
      });

    await handler({
      Records: [
        {
          s3: {
            bucket: { name: 'uploads' },
            object: { key: 'job-1/sample.txt', versionId: 'version-2' },
          },
        },
      ],
    });
    expect(
      (state.s3Send.mock.calls[0]?.[0] as HeadObjectCommand).input.VersionId,
    ).toBe('version-2');
    expect(
      (state.s3Send.mock.calls[1]?.[0] as GetObjectCommand).input.VersionId,
    ).toBe('version-2');

    state.s3Send.mockClear();
    await handler({
      Records: [
        {
          s3: {
            bucket: { name: 'uploads' },
            object: { key: 'job-1/sample.txt', versionId: 'stale' },
          },
        },
      ],
    });
    expect(state.s3Send).not.toHaveBeenCalled();
  });

  it('loads, claims, reads, processes, and completes a job', async () => {
    setSuccessfulObject();

    await expect(
      handler(eventFor('job-1%2Fsample.txt')),
    ).resolves.toBeUndefined();

    expect(state.repository.findById).toHaveBeenCalledWith('job-1');
    expect(state.repository.claimForProcessing).toHaveBeenCalledWith(
      'job-1',
      3,
      960,
      expect.any(String),
    );
    expect(state.s3Send.mock.calls[0]?.[0]).toBeInstanceOf(HeadObjectCommand);
    expect(state.s3Send.mock.calls[1]?.[0]).toBeInstanceOf(GetObjectCommand);
    const completion: unknown = state.repository.markDone.mock.calls[0]?.[1];
    expect(completion).toMatchObject({
      fileType: 'TEXT',
      metrics: { wordCount: 1 },
    });
  });

  const malformedRecords = [
    [{}, 'S3 event record is missing its bucket or object key'],
    [
      { s3: { bucket: { name: 'uploads' }, object: { key: 'bad-key' } } },
      'Invalid S3 object key',
    ],
  ] as const;
  for (const [record, message] of malformedRecords) {
    it(`aggregates malformed event records: ${message}`, async () => {
      try {
        await handler({ Records: [record] });
        expect.fail('Expected malformed record to fail');
      } catch (error) {
        expect(error).toBeInstanceOf(AggregateError);
        if (error instanceof AggregateError) {
          expect(error.errors).toHaveLength(1);
          const detail: unknown = error.errors[0];
          expect(detail).toBeInstanceOf(Error);
          if (detail instanceof Error) {
            expect(detail.message).toContain(message);
          }
        }
      }
      expect(state.repository.findById).not.toHaveBeenCalled();
    });
  }

  it('does not access S3 for terminal or already-claimed jobs', async () => {
    state.repository.claimForProcessing.mockResolvedValueOnce('TERMINAL');
    await expect(handler(eventFor('job-1/file.txt'))).resolves.toBeUndefined();
    expect(state.s3Send).not.toHaveBeenCalled();

    state.repository.claimForProcessing.mockResolvedValueOnce('IN_PROGRESS');
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: 'Job is still processing: job-1' }),
      ],
    });
    expect(state.repository.recordProcessingFailure).not.toHaveBeenCalled();
  });

  it('records failures after a claim when the S3 object is invalid or unreadable', async () => {
    state.s3Send.mockResolvedValueOnce({ ContentLength: 0 });
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: 'Uploaded object size is outside the allowed range',
        }),
      ],
    });

    state.s3Send
      .mockResolvedValueOnce({ ContentLength: 6 })
      .mockResolvedValueOnce({ Body: undefined });
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: 'Uploaded object has no readable body',
        }),
      ],
    });

    expect(state.repository.recordProcessingFailure).toHaveBeenCalledTimes(2);
  });

  it('rejects size mismatches, oversize objects, and invalid UTF-8 content', async () => {
    state.s3Send.mockResolvedValueOnce({ ContentLength: 5 });
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: 'Uploaded object size is outside the allowed range',
        }),
      ],
    });

    vi.stubEnv('MAX_FILE_SIZE_BYTES', '5');
    state.s3Send.mockResolvedValueOnce({ ContentLength: 6 });
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          message: 'Uploaded object size is outside the allowed range',
        }),
      ],
    });
    vi.unstubAllEnvs();

    state.s3Send
      .mockResolvedValueOnce({ ContentLength: 6 })
      .mockResolvedValueOnce({
        Body: {
          transformToByteArray: () => Promise.resolve(new Uint8Array([0xff])),
        },
      });
    await expect(handler(eventFor('job-1/file.txt'))).rejects.toThrow();

    expect(state.repository.recordProcessingFailure).toHaveBeenCalledTimes(3);
  });

  it('aggregates record failures and continues processing later records', async () => {
    state.repository.findById
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({
        jobId: 'job-2',
        correlationId: 'corr-2',
        fileSizeBytes: 6,
      });
    setSuccessfulObject();

    await expect(
      handler(eventFor('job-1/file.txt', 'job-2/file.txt')),
    ).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [expect.objectContaining({ message: 'Job not found: job-1' })],
    });
    expect(state.repository.markDone).toHaveBeenCalledOnce();
  });

  it('preserves the processing error if failure recording also fails', async () => {
    state.s3Send.mockRejectedValueOnce(new Error('S3 unavailable'));
    state.repository.recordProcessingFailure.mockRejectedValueOnce(
      new Error('DynamoDB unavailable'),
    );

    await expect(handler(eventFor('job-1/file.txt'))).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'S3 unavailable' })],
    });
    expect(state.repository.recordProcessingFailure).toHaveBeenCalledOnce();
  });
});
