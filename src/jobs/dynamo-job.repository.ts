import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { createHash } from 'node:crypto';
import type {
  FileProcessingResult,
  JobRecord,
  ProcessingClaimResult,
} from './job.types';
import { configuredResourceName } from '../common/resource-config';

export class DynamoJobRepository {
  private readonly tableName = configuredResourceName(
    process.env.APP_DYNAMODB_TABLE_NAME?.trim() ||
      process.env.JOBS_TABLE_NAME?.trim(),
    'APP_DYNAMODB_TABLE_NAME',
    'file-processing',
  );

  constructor(private readonly dynamo: DynamoDBDocumentClient) {}

  async save(job: JobRecord): Promise<void> {
    await this.dynamo.send(
      new PutCommand({
        TableName: this.tableName,
        Item: job,
      }),
    );
  }

  async saveWithIdempotency(job: JobRecord): Promise<JobRecord | undefined> {
    const mappingKey = this.idempotencyKey(job.idempotencyKey ?? '');
    const nowEpochSeconds = Math.floor(Date.now() / 1000);
    try {
      await this.dynamo.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  PK: mappingKey,
                  SK: 'METADATA',
                  jobId: job.jobId,
                  expiresAtEpochSeconds: job.expiresAtEpochSeconds,
                },
                ConditionExpression:
                  'attribute_not_exists(PK) OR #expires <= :now',
                ExpressionAttributeNames: {
                  '#expires': 'expiresAtEpochSeconds',
                },
                ExpressionAttributeValues: {
                  ':now': nowEpochSeconds,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: job,
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
          ],
        }),
      );
      return undefined;
    } catch (error) {
      if (!(error instanceof TransactionCanceledException)) {
        throw error;
      }
      const existing = await this.findByIdempotencyKey(
        job.idempotencyKey ?? '',
      );
      if (existing) {
        return existing;
      }
      throw error;
    }
  }

  async findById(jobId: string): Promise<JobRecord | undefined> {
    const result = await this.dynamo.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
        ConsistentRead: true,
      }),
    );
    return toJobRecord(result.Item);
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<JobRecord | undefined> {
    const mapping = await this.dynamo.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          PK: this.idempotencyKey(idempotencyKey),
          SK: 'METADATA',
        },
        ConsistentRead: true,
      }),
    );
    const mappingItem: unknown = mapping.Item;
    const expiresAtEpochSeconds =
      typeof mappingItem === 'object' &&
      mappingItem !== null &&
      'expiresAtEpochSeconds' in mappingItem
        ? mappingItem.expiresAtEpochSeconds
        : undefined;
    if (
      typeof expiresAtEpochSeconds === 'number' &&
      expiresAtEpochSeconds <= Math.floor(Date.now() / 1000)
    ) {
      return undefined;
    }
    const jobId =
      typeof mappingItem === 'object' &&
      mappingItem !== null &&
      'jobId' in mappingItem
        ? mappingItem.jobId
        : undefined;
    return typeof jobId === 'string' ? this.findById(jobId) : undefined;
  }

  async markFailedAfterUploadError(
    jobId: string,
    message: string,
  ): Promise<void> {
    await this.dynamo.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
        UpdateExpression:
          'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#errorMessage': 'errorMessage',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':failed': 'FAILED',
          ':message': message,
          ':updatedAt': new Date().toISOString(),
        },
      }),
    );
  }

  async failExpiredProcessing(
    jobId: string,
    nowEpochSeconds: number,
    maximumAttempts: number,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease',
          ConditionExpression:
            '((#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now)) OR #status = :pending) AND #attempts >= :maximumAttempts',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#errorMessage': 'errorMessage',
            '#updatedAt': 'updatedAt',
            '#lease': 'processingLeaseUntilEpochSeconds',
            '#attempts': 'retryCount',
          },
          ExpressionAttributeValues: {
            ':failed': 'FAILED',
            ':processing': 'PROCESSING',
            ':pending': 'PENDING',
            ':message': 'Processing attempts exhausted after a timeout',
            ':now': nowEpochSeconds,
            ':maximumAttempts': maximumAttempts,
            ':updatedAt': new Date().toISOString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }

  async claimForProcessing(
    jobId: string,
    maximumAttempts: number,
    leaseSeconds: number,
  ): Promise<ProcessingClaimResult> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :processing, #lease = :leaseUntil, #updatedAt = :updatedAt ADD #attempts :one',
          ConditionExpression:
            '(#status = :pending OR (#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now))) AND (attribute_not_exists(#attempts) OR #attempts < :maximumAttempts)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#lease': 'processingLeaseUntilEpochSeconds',
            '#attempts': 'retryCount',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':pending': 'PENDING',
            ':processing': 'PROCESSING',
            ':leaseUntil': now + leaseSeconds,
            ':now': now,
            ':maximumAttempts': maximumAttempts,
            ':one': 1,
            ':updatedAt': new Date(now * 1000).toISOString(),
          },
        }),
      );
      return 'CLAIMED';
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) {
        throw error;
      }
      const job = await this.findById(jobId);
      if (!job) {
        throw new Error(`Job not found: ${jobId}`);
      }
      if (
        job.status === 'PROCESSING' &&
        job.processingLeaseUntilEpochSeconds !== undefined &&
        job.processingLeaseUntilEpochSeconds > now
      ) {
        return 'IN_PROGRESS';
      }
      if (job.status === 'PROCESSING' || job.status === 'PENDING') {
        if (await this.failExpiredProcessing(jobId, now, maximumAttempts)) {
          return 'TERMINAL';
        }
        return 'IN_PROGRESS';
      }
      return 'TERMINAL';
    }
  }

  async markDone(jobId: string, result: FileProcessingResult): Promise<void> {
    await this.dynamo.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
        UpdateExpression:
          'SET #status = :done, #resultJson = :result, #updatedAt = :updatedAt REMOVE #errorMessage, #lease',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#resultJson': 'resultJson',
          '#errorMessage': 'errorMessage',
          '#lease': 'processingLeaseUntilEpochSeconds',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':done': 'DONE',
          ':result': JSON.stringify(result),
          ':updatedAt': new Date().toISOString(),
        },
      }),
    );
  }

  async recordProcessingFailure(
    jobId: string,
    errorMessage: string,
    maximumAttempts: number,
  ): Promise<void> {
    const job = await this.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    const status = job.retryCount >= maximumAttempts ? 'FAILED' : 'PENDING';
    await this.dynamo.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
        UpdateExpression:
          'SET #status = :status, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#errorMessage': 'errorMessage',
          '#updatedAt': 'updatedAt',
          '#lease': 'processingLeaseUntilEpochSeconds',
        },
        ExpressionAttributeValues: {
          ':status': status,
          ':message': errorMessage,
          ':updatedAt': new Date().toISOString(),
        },
      }),
    );
  }

  async markFailedAfterRetries(
    jobId: string,
    errorMessage: string,
    nowEpochSeconds: number,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease',
          ConditionExpression:
            '#status = :pending OR (#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now))',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#errorMessage': 'errorMessage',
            '#updatedAt': 'updatedAt',
            '#lease': 'processingLeaseUntilEpochSeconds',
          },
          ExpressionAttributeValues: {
            ':failed': 'FAILED',
            ':pending': 'PENDING',
            ':processing': 'PROCESSING',
            ':now': nowEpochSeconds,
            ':message': errorMessage,
            ':updatedAt': new Date().toISOString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return false;
      }
      throw error;
    }
  }

  private idempotencyKey(rawKey: string): string {
    const digest = createHash('sha256').update(rawKey, 'utf8').digest('hex');
    return `IDEMPOTENCY#${digest}`;
  }
}

function toJobRecord(value: unknown): JobRecord | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const item = value as Record<string, unknown>;
  if (
    typeof item.PK !== 'string' ||
    typeof item.SK !== 'string' ||
    typeof item.jobId !== 'string' ||
    typeof item.fileName !== 'string' ||
    typeof item.correlationId !== 'string' ||
    typeof item.status !== 'string' ||
    !['PENDING', 'PROCESSING', 'DONE', 'FAILED'].includes(item.status) ||
    typeof item.createdAt !== 'string' ||
    typeof item.updatedAt !== 'string' ||
    typeof item.retryCount !== 'number' ||
    typeof item.fileSizeBytes !== 'number'
  ) {
    throw new Error('DynamoDB job item does not match the job schema');
  }
  return {
    PK: item.PK,
    SK: 'METADATA',
    jobId: item.jobId,
    fileName: item.fileName,
    correlationId: item.correlationId,
    ...(typeof item.idempotencyKey === 'string'
      ? { idempotencyKey: item.idempotencyKey }
      : {}),
    status: item.status as JobRecord['status'],
    ...(typeof item.errorMessage === 'string'
      ? { errorMessage: item.errorMessage }
      : {}),
    ...(typeof item.resultJson === 'string'
      ? { resultJson: item.resultJson }
      : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    retryCount: item.retryCount,
    fileSizeBytes: item.fileSizeBytes,
    ...(typeof item.processingLeaseUntilEpochSeconds === 'number'
      ? {
          processingLeaseUntilEpochSeconds:
            item.processingLeaseUntilEpochSeconds,
        }
      : {}),
    ...(typeof item.expiresAtEpochSeconds === 'number'
      ? { expiresAtEpochSeconds: item.expiresAtEpochSeconds }
      : {}),
  };
}
