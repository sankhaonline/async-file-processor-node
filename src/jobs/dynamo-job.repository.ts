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
    const mappingKey = this.idempotencyKey(
      job.idempotencyKey ?? '',
      job.ownerId,
    );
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
        job.ownerId,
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
    ownerId?: string,
  ): Promise<JobRecord | undefined> {
    const mapping = await this.dynamo.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          PK: this.idempotencyKey(idempotencyKey, ownerId),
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
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt',
          ConditionExpression: '#status = :pending AND #attempts = :zero',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#attempts': 'retryCount',
            '#errorMessage': 'errorMessage',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':failed': 'FAILED',
            ':pending': 'PENDING',
            ':zero': 0,
            ':message': message,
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

  async finishUploadReservation(
    jobId: string,
    deadline: number,
    objectVersionId?: string,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression: objectVersionId
            ? 'SET #version = :version REMOVE #reservation'
            : 'REMOVE #reservation',
          ConditionExpression:
            '#reservation = :deadline AND #status <> :failed',
          ExpressionAttributeNames: {
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#status': 'status',
            ...(objectVersionId ? { '#version': 'objectVersionId' } : {}),
          },
          ExpressionAttributeValues: {
            ':deadline': deadline,
            ':failed': 'FAILED',
            ...(objectVersionId ? { ':version': objectVersionId } : {}),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async attachMultipartUpload(
    jobId: string,
    uploadId: string,
    partSizeBytes: number,
    deadline: number,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression: 'SET #uploadId = :uploadId, #partSize = :partSize',
          ConditionExpression:
            '#status = :pending AND #reservation = :deadline AND #attempts = :zero',
          ExpressionAttributeNames: {
            '#uploadId': 'multipartUploadId',
            '#partSize': 'multipartPartSizeBytes',
            '#status': 'status',
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#attempts': 'retryCount',
          },
          ExpressionAttributeValues: {
            ':uploadId': uploadId,
            ':partSize': partSizeBytes,
            ':pending': 'PENDING',
            ':deadline': deadline,
            ':zero': 0,
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async completeMultipartUpload(
    jobId: string,
    uploadId: string,
    objectVersionId: string,
    deadline: number,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #version = :version, #updatedAt = :updatedAt REMOVE #reservation, #uploadId',
          ConditionExpression:
            '#status = :pending AND #reservation = :deadline AND #uploadId = :uploadId AND #attempts = :zero',
          ExpressionAttributeNames: {
            '#version': 'objectVersionId',
            '#updatedAt': 'updatedAt',
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#uploadId': 'multipartUploadId',
            '#status': 'status',
            '#attempts': 'retryCount',
          },
          ExpressionAttributeValues: {
            ':version': objectVersionId,
            ':updatedAt': new Date().toISOString(),
            ':pending': 'PENDING',
            ':deadline': deadline,
            ':uploadId': uploadId,
            ':zero': 0,
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async abortMultipartUpload(
    jobId: string,
    uploadId: string,
    deadline: number,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :failed, #error = :message, #updatedAt = :updatedAt REMOVE #reservation, #uploadId',
          ConditionExpression:
            '#status = :pending AND #reservation = :deadline AND #uploadId = :uploadId AND #attempts = :zero',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#error': 'errorMessage',
            '#updatedAt': 'updatedAt',
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#uploadId': 'multipartUploadId',
            '#attempts': 'retryCount',
          },
          ExpressionAttributeValues: {
            ':failed': 'FAILED',
            ':message': 'Multipart upload was aborted',
            ':updatedAt': new Date().toISOString(),
            ':pending': 'PENDING',
            ':deadline': deadline,
            ':uploadId': uploadId,
            ':zero': 0,
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async resolveExpiredUpload(
    jobId: string,
    deadline: number,
    missing: boolean,
    retryCount: number,
    objectVersionId?: string,
  ): Promise<boolean> {
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression: missing
            ? 'SET #status = :failed, #error = :message, #updatedAt = :updatedAt REMOVE #reservation, #uploadId'
            : objectVersionId
              ? 'SET #version = :version REMOVE #reservation, #uploadId'
              : 'REMOVE #reservation, #uploadId',
          ConditionExpression:
            '#status = :pending AND #reservation = :deadline AND #attempts = :attempts',
          ExpressionAttributeNames: {
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#status': 'status',
            '#attempts': 'retryCount',
            '#uploadId': 'multipartUploadId',
            ...(!missing && objectVersionId
              ? { '#version': 'objectVersionId' }
              : {}),
            ...(missing
              ? { '#error': 'errorMessage', '#updatedAt': 'updatedAt' }
              : {}),
          },
          ExpressionAttributeValues: {
            ':pending': 'PENDING',
            ':deadline': deadline,
            ':attempts': retryCount,
            ...(missing
              ? {
                  ':failed': 'FAILED',
                  ':message':
                    'Upload reservation expired before the object was available',
                  ':updatedAt': new Date().toISOString(),
                }
              : objectVersionId
                ? { ':version': objectVersionId }
                : {}),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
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
            'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease, #claimToken',
          ConditionExpression:
            '((#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now)) OR #status = :pending) AND #attempts >= :maximumAttempts',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#errorMessage': 'errorMessage',
            '#updatedAt': 'updatedAt',
            '#lease': 'processingLeaseUntilEpochSeconds',
            '#claimToken': 'processingClaimToken',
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
    claimToken: string,
  ): Promise<ProcessingClaimResult> {
    const now = Math.floor(Date.now() / 1000);
    try {
      await this.dynamo.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
          UpdateExpression:
            'SET #status = :processing, #lease = :leaseUntil, #claimToken = :claimToken, #updatedAt = :updatedAt ADD #attempts :one',
          ConditionExpression:
            '(#status = :pending OR (#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now))) AND (#status <> :pending OR attribute_not_exists(#reservation)) AND (attribute_not_exists(#attempts) OR #attempts < :maximumAttempts)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#lease': 'processingLeaseUntilEpochSeconds',
            '#attempts': 'retryCount',
            '#reservation': 'uploadReservationUntilEpochSeconds',
            '#claimToken': 'processingClaimToken',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':pending': 'PENDING',
            ':processing': 'PROCESSING',
            ':leaseUntil': now + leaseSeconds,
            ':now': now,
            ':maximumAttempts': maximumAttempts,
            ':one': 1,
            ':claimToken': claimToken,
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

  async markDone(
    jobId: string,
    result: FileProcessingResult,
    claimToken: string,
  ): Promise<void> {
    await this.dynamo.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { PK: `JOB#${jobId}`, SK: 'METADATA' },
        UpdateExpression:
          'SET #status = :done, #resultJson = :result, #updatedAt = :updatedAt REMOVE #errorMessage, #lease, #claimToken',
        ConditionExpression:
          '#status = :processing AND #claimToken = :claimToken',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#resultJson': 'resultJson',
          '#errorMessage': 'errorMessage',
          '#lease': 'processingLeaseUntilEpochSeconds',
          '#updatedAt': 'updatedAt',
          '#claimToken': 'processingClaimToken',
        },
        ExpressionAttributeValues: {
          ':done': 'DONE',
          ':processing': 'PROCESSING',
          ':claimToken': claimToken,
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
    claimToken: string,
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
          'SET #status = :status, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease, #claimToken',
        ConditionExpression:
          '#status = :processing AND #claimToken = :claimToken',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#errorMessage': 'errorMessage',
          '#updatedAt': 'updatedAt',
          '#lease': 'processingLeaseUntilEpochSeconds',
          '#claimToken': 'processingClaimToken',
        },
        ExpressionAttributeValues: {
          ':status': status,
          ':processing': 'PROCESSING',
          ':claimToken': claimToken,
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
            'SET #status = :failed, #errorMessage = :message, #updatedAt = :updatedAt REMOVE #lease, #claimToken',
          ConditionExpression:
            '#status = :pending OR (#status = :processing AND (attribute_not_exists(#lease) OR #lease <= :now))',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#errorMessage': 'errorMessage',
            '#updatedAt': 'updatedAt',
            '#lease': 'processingLeaseUntilEpochSeconds',
            '#claimToken': 'processingClaimToken',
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

  private idempotencyKey(rawKey: string, ownerId?: string): string {
    const value = ownerId ? JSON.stringify([ownerId, rawKey]) : rawKey;
    const digest = createHash('sha256').update(value, 'utf8').digest('hex');
    return `IDEMPOTENCY#${digest}`;
  }
}

function toJobRecord(value: unknown): JobRecord | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const item = value as Record<string, unknown>;
  if (
    ('ownerId' in item && typeof item.ownerId !== 'string') ||
    ('contentType' in item && typeof item.contentType !== 'string') ||
    ('uploadMode' in item &&
      item.uploadMode !== 'DIRECT' &&
      item.uploadMode !== 'MULTIPART') ||
    ('multipartUploadId' in item &&
      typeof item.multipartUploadId !== 'string') ||
    ('multipartPartSizeBytes' in item &&
      (typeof item.multipartPartSizeBytes !== 'number' ||
        !Number.isSafeInteger(item.multipartPartSizeBytes) ||
        item.multipartPartSizeBytes <= 0)) ||
    ('multipartTotalParts' in item &&
      (typeof item.multipartTotalParts !== 'number' ||
        !Number.isSafeInteger(item.multipartTotalParts) ||
        item.multipartTotalParts <= 0)) ||
    ('objectVersionId' in item && typeof item.objectVersionId !== 'string') ||
    ('uploadReservationUntilEpochSeconds' in item &&
      (typeof item.uploadReservationUntilEpochSeconds !== 'number' ||
        !Number.isSafeInteger(item.uploadReservationUntilEpochSeconds))) ||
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
    ...(typeof item.ownerId === 'string' ? { ownerId: item.ownerId } : {}),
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
    ...(typeof item.contentType === 'string'
      ? { contentType: item.contentType }
      : {}),
    ...(item.uploadMode === 'DIRECT' || item.uploadMode === 'MULTIPART'
      ? { uploadMode: item.uploadMode }
      : {}),
    ...(typeof item.multipartUploadId === 'string'
      ? { multipartUploadId: item.multipartUploadId }
      : {}),
    ...(typeof item.multipartPartSizeBytes === 'number'
      ? { multipartPartSizeBytes: item.multipartPartSizeBytes }
      : {}),
    ...(typeof item.multipartTotalParts === 'number'
      ? { multipartTotalParts: item.multipartTotalParts }
      : {}),
    ...(typeof item.objectVersionId === 'string'
      ? { objectVersionId: item.objectVersionId }
      : {}),
    ...(typeof item.processingLeaseUntilEpochSeconds === 'number'
      ? {
          processingLeaseUntilEpochSeconds:
            item.processingLeaseUntilEpochSeconds,
        }
      : {}),
    ...(typeof item.uploadReservationUntilEpochSeconds === 'number'
      ? {
          uploadReservationUntilEpochSeconds:
            item.uploadReservationUntilEpochSeconds,
        }
      : {}),
    ...(typeof item.expiresAtEpochSeconds === 'number'
      ? { expiresAtEpochSeconds: item.expiresAtEpochSeconds }
      : {}),
  };
}
