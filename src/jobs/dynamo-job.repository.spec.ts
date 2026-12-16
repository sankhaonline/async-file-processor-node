import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import type { JobRecord } from './job.types';
import { DynamoJobRepository } from './dynamo-job.repository';

describe('DynamoJobRepository idempotency expiry', () => {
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
