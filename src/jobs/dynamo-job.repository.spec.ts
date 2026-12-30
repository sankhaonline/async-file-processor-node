import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import type { JobRecord } from './job.types';
import { DynamoJobRepository } from './dynamo-job.repository';

describe('DynamoJobRepository idempotency expiry', () => {
  it('scopes idempotency mappings to the authenticated owner', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);
    await repository.saveWithIdempotency({
      ...validJob(),
      ownerId: 'owner-1',
    });
    await repository.saveWithIdempotency({
      ...validJob(),
      ownerId: 'owner-2',
    });
    const first = send.mock.calls[0]?.[0] as TransactWriteCommand;
    const second = send.mock.calls[1]?.[0] as TransactWriteCommand;
    expect(first.input.TransactItems?.[0]?.Put?.Item?.PK).not.toEqual(
      second.input.TransactItems?.[0]?.Put?.Item?.PK,
    );
  });

  it('allows an expired mapping to be replaced in the reservation transaction', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);
    const job: JobRecord = {
      PK: 'JOB#new-job',
      SK: 'METADATA',
      jobId: 'new-job',
      fileName: 'sample.txt',
      correlationId: 'correlation',
      idempotencyKey: 'retry-key',
      status: 'PENDING',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      retryCount: 0,
      fileSizeBytes: 6,
      expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 86_400,
    };

    await repository.saveWithIdempotency(job);

    const command = send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(command.input.TransactItems?.[0]?.Put?.ConditionExpression).toBe(
      'attribute_not_exists(PK) OR #expires <= :now',
    );
    expect(
      command.input.TransactItems?.[0]?.Put?.ExpressionAttributeNames,
    ).toEqual({ '#expires': 'expiresAtEpochSeconds' });
    expect(
      command.input.TransactItems?.[0]?.Put?.ExpressionAttributeValues,
    ).toHaveProperty(':now');
  });

  it('does not return a job for an expired mapping still awaiting TTL deletion', async () => {
    const send = vi.fn().mockResolvedValue({
      Item: {
        PK: 'IDEMPOTENCY#digest',
        SK: 'METADATA',
        jobId: 'old-job',
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) - 1,
      },
    });
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.findByIdempotencyKey('retry-key'),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('DynamoJobRepository job lifecycle', () => {
  it('guards reservation reconciliation against concurrent processing attempts', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await repository.resolveExpiredUpload('job-1', 123, true, 0);
    await repository.resolveExpiredUpload('job-1', 123, false, 1);
    for (const [command] of send.mock.calls as [UpdateCommand][]) {
      expect(command.input.ConditionExpression).toBe(
        '#status = :pending AND #reservation = :deadline AND #attempts = :attempts',
      );
    }
    expect(
      (send.mock.calls[0][0] as UpdateCommand).input
        .ExpressionAttributeValues?.[':attempts'],
    ).toBe(0);
    expect(
      (send.mock.calls[1][0] as UpdateCommand).input
        .ExpressionAttributeValues?.[':attempts'],
    ).toBe(1);
  });

  it('saves jobs and validates normalized DynamoDB records', async () => {
    const send = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({
      Item: validJob(),
    });
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await repository.save(validJob());
    await expect(repository.findById('job-1')).resolves.toMatchObject({
      jobId: 'job-1',
      status: 'PENDING',
    });

    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(PutCommand);
    expect((send.mock.calls[1]?.[0] as GetCommand).input).toMatchObject({
      Key: { PK: 'JOB#job-1', SK: 'METADATA' },
      ConsistentRead: true,
    });
  });

  it('rejects malformed job records and returns empty for missing records', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Item: { PK: 'JOB#job-1' } })
      .mockResolvedValueOnce({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(repository.findById('job-1')).rejects.toThrow(
      'DynamoDB job item does not match the job schema',
    );
    await expect(repository.findById('missing')).resolves.toBeUndefined();
  });

  it('returns an existing job after a cancelled idempotency transaction', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(transactionFailure())
      .mockResolvedValueOnce({
        Item: {
          jobId: 'job-1',
          expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
        },
      })
      .mockResolvedValueOnce({ Item: validJob() });
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.saveWithIdempotency(validJob()),
    ).resolves.toMatchObject({
      jobId: 'job-1',
    });
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(TransactWriteCommand);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(GetCommand);
    expect(send.mock.calls[2]?.[0]).toBeInstanceOf(GetCommand);
  });

  it('rethrows cancelled idempotency transactions without a mapping', async () => {
    const error = transactionFailure();
    const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(repository.saveWithIdempotency(validJob())).rejects.toBe(
      error,
    );
  });

  it('returns no job for expired or malformed idempotency mappings', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Item: { expiresAtEpochSeconds: Math.floor(Date.now() / 1000) - 1 },
      })
      .mockResolvedValueOnce({ Item: { jobId: 7 } });
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.findByIdempotencyKey('expired'),
    ).resolves.toBeUndefined();
    await expect(
      repository.findByIdempotencyKey('malformed'),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('marks jobs failed and honors conditional-check outcomes', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conditionalFailure())
      .mockRejectedValueOnce(new Error('DynamoDB unavailable'));
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await repository.markFailedAfterUploadError('job-1', 'upload failed');
    await expect(
      repository.failExpiredProcessing('job-1', 10, 3),
    ).resolves.toBe(true);
    await expect(
      repository.failExpiredProcessing('job-1', 10, 3),
    ).resolves.toBe(false);
    await expect(
      repository.failExpiredProcessing('job-1', 10, 3),
    ).rejects.toThrow('DynamoDB unavailable');
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(UpdateCommand);
    expect(
      (send.mock.calls[0]?.[0] as UpdateCommand).input.ConditionExpression,
    ).toBe('#status = :pending AND #attempts = :zero');
  });

  it('claims a job and returns each conditional claim outcome', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: validJob({ status: 'DONE' }) })
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: validJob({ status: 'PROCESSING' }) })
      .mockRejectedValueOnce(conditionalFailure())
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: validJob({ status: 'PENDING' }) })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.claimForProcessing('job-1', 3, 70, 'token'),
    ).resolves.toBe('CLAIMED');
    await expect(
      repository.claimForProcessing('job-2', 3, 70, 'token'),
    ).resolves.toBe('TERMINAL');
    await expect(
      repository.claimForProcessing('job-3', 3, 70, 'token'),
    ).resolves.toBe('IN_PROGRESS');
    await expect(
      repository.claimForProcessing('job-4', 3, 70, 'token'),
    ).resolves.toBe('TERMINAL');
    await expect(
      repository.claimForProcessing('job-5', 3, 70, 'token'),
    ).resolves.toBe('CLAIMED');
  });

  it('returns in progress for a live lease and errors for missing jobs', async () => {
    const liveJob = validJob({
      status: 'PROCESSING',
      processingLeaseUntilEpochSeconds: Math.floor(Date.now() / 1000) + 60,
    });
    const send = vi
      .fn()
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: liveJob })
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: validJob({ status: 'PENDING' }) })
      .mockRejectedValueOnce(conditionalFailure())
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.claimForProcessing('live', 3, 70, 'token'),
    ).resolves.toBe('IN_PROGRESS');
    await expect(
      repository.claimForProcessing('expired', 3, 70, 'token'),
    ).resolves.toBe('IN_PROGRESS');
    await expect(
      repository.claimForProcessing('missing', 3, 70, 'token'),
    ).rejects.toThrow('Job not found: missing');
  });

  it('marks completed and failed processing jobs with the right retry status', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Item: validJob({ retryCount: 1 }) })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Item: validJob({ retryCount: 3 }) })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conditionalFailure());
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await repository.markDone(
      'job-1',
      {
        fileType: 'TEXT',
        metrics: { wordCount: 2 },
      },
      'token',
    );
    await repository.recordProcessingFailure('job-1', 'temporary', 3, 'token');
    await repository.recordProcessingFailure('job-1', 'final', 3, 'token');
    await expect(
      repository.markFailedAfterRetries('job-1', 'retries exhausted', 10),
    ).resolves.toBe(true);
    await expect(
      repository.markFailedAfterRetries('job-1', 'stale state', 10),
    ).resolves.toBe(false);

    const updateCalls = send.mock.calls.map(([command]) =>
      command instanceof UpdateCommand ? command.input : undefined,
    );
    expect(updateCalls[0]?.ExpressionAttributeValues?.[':done']).toBe('DONE');
    expect(updateCalls[0]?.ConditionExpression).toBe(
      '#status = :processing AND #claimToken = :claimToken',
    );
    expect(updateCalls[2]?.ConditionExpression).toBe(
      '#status = :processing AND #claimToken = :claimToken',
    );
    expect(updateCalls[2]?.ExpressionAttributeValues?.[':status']).toBe(
      'PENDING',
    );
    expect(updateCalls[4]?.ExpressionAttributeValues?.[':status']).toBe(
      'FAILED',
    );
  });

  it('does not record a processing failure when its job is missing', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.recordProcessingFailure('missing', 'failure', 3, 'token'),
    ).rejects.toThrow('Job not found: missing');
    expect(send).toHaveBeenCalledOnce();
  });

  it('rejects a stale worker when its claim no longer owns the job', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(conditionalFailure())
      .mockResolvedValueOnce({ Item: validJob({ status: 'PROCESSING' }) })
      .mockRejectedValueOnce(conditionalFailure());
    const repository = new DynamoJobRepository({
      send,
    } as unknown as DynamoDBDocumentClient);

    await expect(
      repository.markDone(
        'job-1',
        {
          fileType: 'TEXT',
          metrics: { wordCount: 2 },
        },
        'stale-token',
      ),
    ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
    await expect(
      repository.recordProcessingFailure('job-1', 'late', 3, 'stale-token'),
    ).rejects.toBeInstanceOf(ConditionalCheckFailedException);
    const completion = send.mock.calls[0]?.[0] as UpdateCommand;
    const failure = send.mock.calls[2]?.[0] as UpdateCommand;
    expect(completion.input.ExpressionAttributeValues?.[':claimToken']).toBe(
      'stale-token',
    );
    expect(failure.input.ExpressionAttributeValues?.[':claimToken']).toBe(
      'stale-token',
    );
  });
});

function validJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    PK: 'JOB#job-1',
    SK: 'METADATA',
    jobId: 'job-1',
    fileName: 'sample.txt',
    correlationId: 'correlation',
    status: 'PENDING',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    retryCount: 0,
    fileSizeBytes: 6,
    ...overrides,
  };
}

function conditionalFailure(): ConditionalCheckFailedException {
  return Object.setPrototypeOf(
    new Error('conditional check failed'),
    ConditionalCheckFailedException.prototype,
  ) as ConditionalCheckFailedException;
}

function transactionFailure(): TransactionCanceledException {
  return Object.setPrototypeOf(
    new Error('transaction cancelled'),
    TransactionCanceledException.prototype,
  ) as TransactionCanceledException;
}
