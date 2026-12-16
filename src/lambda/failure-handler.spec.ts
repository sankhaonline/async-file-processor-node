import { beforeEach, describe, expect, it, vi } from 'vitest';

const repository = vi.hoisted(() => ({
  markFailedAfterRetries: vi.fn(),
  findById: vi.fn(),
}));

vi.mock('../aws/client-factory', () => ({
  createDynamoDocumentClient: vi.fn(),
}));
vi.mock('../jobs/dynamo-job.repository', () => ({
  DynamoJobRepository: vi.fn(function () {
    return repository;
  }),
}));

import { handler } from './failure-handler';

describe('failure handler', () => {
  beforeEach(() => {
    repository.markFailedAfterRetries.mockResolvedValue(true);
  });

  it.each([
    ['invalid JSON', '{'],
    ['null payload', 'null'],
    ['missing S3 records', '{}'],
    ['empty S3 records', '{"requestPayload":{"Records":[]}}'],
    ['missing object key', '{"requestPayload":{"Records":[null]}}'],
    [
      'non-string object key',
      '{"requestPayload":{"Records":[{"s3":{"object":{"key":123}}}]}}',
    ],
    [
      'invalid key encoding',
      '{"requestPayload":{"Records":[{"s3":{"object":{"key":"job%ZZ"}}}]}}',
    ],
    [
      'invalid object key',
      '{"requestPayload":{"Records":[{"s3":{"object":{"key":"invalid"}}}]}}',
    ],
  ])('rejects %s so SQS can retry and redrive it', async (_name, body) => {
    await expect(
      handler({ Records: [{ messageId: 'message', body }] }),
    ).rejects.toThrow();
    expect(repository.markFailedAfterRetries).not.toHaveBeenCalled();
  });

  it('marks a valid S3 event job failed', async () => {
    await handler({
      Records: [
        {
          messageId: 'message',
          body: JSON.stringify({
            requestPayload: {
              Records: [{ s3: { object: { key: 'job-1%2Ffile.txt' } } }],
            },
          }),
        },
      ],
    });

    expect(repository.markFailedAfterRetries).toHaveBeenCalledWith(
      'job-1',
      expect.stringContaining('Processing retries exhausted'),
      expect.any(Number),
    );
  });

  it('acknowledges a valid event when the job is already terminal', async () => {
    repository.markFailedAfterRetries.mockResolvedValue(false);
    repository.findById.mockResolvedValue({ status: 'DONE' });

    await expect(
      handler({
        Records: [
          {
            messageId: 'message',
            body: JSON.stringify({
              requestPayload: {
                Records: [{ s3: { object: { key: 'job-1%2Ffile.txt' } } }],
              },
            }),
          },
        ],
      }),
    ).resolves.toBeUndefined();
  });
});
