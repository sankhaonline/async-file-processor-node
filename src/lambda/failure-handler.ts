import { createDynamoDocumentClient } from '../aws/client-factory';
import { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import { structuredLogger } from '../common/structured-logger';

interface SqsRecord {
  messageId?: string;
  body?: string;
}

interface SqsEvent {
  Records?: SqsRecord[];
}

const repository = new DynamoJobRepository(createDynamoDocumentClient());

export async function handler(event: SqsEvent): Promise<void> {
  for (const message of event?.Records ?? []) {
    await processMessage(message);
  }
}

async function processMessage(message: SqsRecord): Promise<void> {
  let failureRecord: Record<string, unknown>;
  try {
    failureRecord = JSON.parse(message.body ?? '') as Record<string, unknown>;
  } catch (error) {
    structuredLogger.error(
      `Unable to parse asynchronous failure message ${message.messageId ?? ''}`,
      error instanceof Error ? error.stack : String(error),
    );
    return;
  }

  const payload = failureRecord.requestPayload as
    { Records?: unknown[]; records?: unknown[] } | undefined;
  const records = payload?.Records ?? payload?.records;
  if (!Array.isArray(records)) {
    structuredLogger.error(
      `Failure message ${message.messageId ?? ''} does not contain S3 records`,
    );
    return;
  }

  const requestContext = failureRecord.requestContext as
    { approximateInvokeCount?: unknown } | undefined;
  const responseContext = failureRecord.responseContext as
    { functionError?: unknown } | undefined;
  const invocationCount = Number(requestContext?.approximateInvokeCount ?? 0);
  const functionError =
    typeof responseContext?.functionError === 'string'
      ? responseContext.functionError
      : 'unknown';
  const errorMessage =
    `Processing retries exhausted after ${invocationCount} invocations ` +
    `(functionError=${functionError})`;

  for (const value of records) {
    const record = value as S3EventRecord;
    const encodedKey = record.s3?.object?.key;
    if (!encodedKey) {
      structuredLogger.error(
        `Failure message ${message.messageId ?? ''} contains a record without an object key`,
      );
      continue;
    }
    const objectKey = decodeURIComponent(encodedKey.replace(/\+/g, ' '));
    const separator = objectKey.indexOf('/');
    if (separator <= 0) {
      structuredLogger.error(
        `Failure message ${message.messageId ?? ''} contains an invalid object key`,
      );
      continue;
    }
    await markFailed(
      objectKey.slice(0, separator),
      errorMessage,
      message.messageId ?? '',
    );
  }
}

async function markFailed(
  jobId: string,
  errorMessage: string,
  messageId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = Math.floor(Date.now() / 1000);
    if (await repository.markFailedAfterRetries(jobId, errorMessage, now)) {
      structuredLogger.error(`Job marked FAILED after retries: ${jobId}`);
      return;
    }

    const job = await repository.findById(jobId);
    if (!job || job.status === 'DONE' || job.status === 'FAILED') {
      structuredLogger.log(`Job is already terminal or missing: ${jobId}`);
      return;
    }
    if (
      job.status === 'PROCESSING' &&
      job.processingLeaseUntilEpochSeconds !== undefined &&
      job.processingLeaseUntilEpochSeconds > now
    ) {
      throw new Error(`Job still has an active processing lease: ${jobId}`);
    }
  }
  throw new Error(
    `Unable to finalize exhausted job after concurrent status changes: ${messageId}`,
  );
}

interface S3EventRecord {
  s3?: { object?: { key?: string } };
}
