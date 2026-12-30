import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  createDynamoDocumentClient,
  createS3Client,
} from '../aws/client-factory';
import { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import type { FileProcessingResult } from '../jobs/job.types';
import { FileProcessorFactory } from '../processor/file-processor.factory';
import { structuredLogger } from '../common/structured-logger';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

interface S3EventRecord {
  s3?: {
    bucket?: { name?: string };
    object?: { key?: string; versionId?: string };
  };
}

export interface S3Event {
  Records?: S3EventRecord[];
  records?: S3EventRecord[];
}

const repository = new DynamoJobRepository(createDynamoDocumentClient());
const s3: S3Client = createS3Client();
const processorFactory = new FileProcessorFactory();
const maximumAttempts = Number(process.env.MAXIMUM_RETRIES ?? 2) + 1;
const processingLeaseSeconds = Number(
  process.env.PROCESSING_LEASE_SECONDS ?? 960,
);
const defaultMaxFileSizeBytes = 1_073_741_824;

export async function handler(event: S3Event): Promise<void> {
  const records = event?.Records ?? event?.records ?? [];
  if (!Array.isArray(records) || records.length === 0) {
    structuredLogger.warn('Received empty S3 event');
    return;
  }

  const failures: Error[] = [];
  for (const record of records) {
    try {
      await processRecord(record);
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, 'One or more S3 records failed');
  }
}

async function processRecord(record: S3EventRecord): Promise<void> {
  const bucketName = record.s3?.bucket?.name;
  const encodedKey = record.s3?.object?.key;
  if (!bucketName || !encodedKey) {
    throw new Error('S3 event record is missing its bucket or object key');
  }
  const objectKey = decodeURIComponent(encodedKey.replace(/\+/g, ' '));
  const separator = objectKey.indexOf('/');
  if (separator <= 0) {
    throw new Error(`Invalid S3 object key: ${objectKey}`);
  }
  const jobId = objectKey.slice(0, separator);
  let claimed = false;
  const claimToken = randomUUID();
  let correlationId = '';

  try {
    const job = await repository.findById(jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }
    if (
      typeof job.fileName === 'string' &&
      objectKey !== `${jobId}/${job.fileName}`
    ) {
      throw new Error(`S3 event object key does not match job: ${jobId}`);
    }
    const eventVersionId = record.s3?.object?.versionId;
    if (
      eventVersionId &&
      job.objectVersionId &&
      eventVersionId !== job.objectVersionId
    ) {
      structuredLogger.log(
        `Ignoring stale S3 object version: jobId=${jobId}; versionId=${eventVersionId}`,
      );
      return;
    }
    if (job.uploadReservationUntilEpochSeconds !== undefined) {
      throw new Error(`Upload is not complete for job: ${jobId}`);
    }
    correlationId = job.correlationId;
    structuredLogger.log(
      `Processing started: jobId=${jobId}; correlationId=${correlationId}`,
    );

    const claim = await repository.claimForProcessing(
      jobId,
      maximumAttempts,
      processingLeaseSeconds,
      claimToken,
    );
    if (claim === 'TERMINAL') {
      structuredLogger.log(
        `Job is already terminal: jobId=${jobId}; correlationId=${correlationId}`,
      );
      return;
    }
    if (claim === 'IN_PROGRESS') {
      throw new Error(`Job is still processing: ${jobId}`);
    }
    claimed = true;

    const selectedVersionId = job.objectVersionId ?? eventVersionId;
    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        ...(selectedVersionId ? { VersionId: selectedVersionId } : {}),
      }),
    );
    const actualSize = head.ContentLength ?? 0;
    const maximumSize = Number(
      process.env.MAX_FILE_SIZE_BYTES ?? defaultMaxFileSizeBytes,
    );
    if (
      actualSize <= 0 ||
      actualSize > maximumSize ||
      actualSize !== job.fileSizeBytes
    ) {
      throw new Error('Uploaded object size is outside the allowed range');
    }

    if (
      job.objectVersionId &&
      head.VersionId &&
      head.VersionId !== job.objectVersionId
    ) {
      throw new Error('Uploaded object version does not match the job');
    }
    const object = await s3.send(
      new GetObjectCommand({
        Bucket: bucketName,
        Key: objectKey,
        ...(selectedVersionId ? { VersionId: selectedVersionId } : {}),
      }),
    );
    if (!object.Body) {
      throw new Error('Uploaded object has no readable body');
    }
    const processor = processorFactory.getProcessor(objectKey);
    let result: FileProcessingResult;
    if (object.Body instanceof Readable && processor.processStream) {
      result = await processor.processStream(object.Body);
    } else {
      const bytes = await object.Body.transformToByteArray();
      const content = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
      result = processor.process(content);
    }

    await repository.markDone(jobId, result, claimToken);
    structuredLogger.log(
      `Processing completed successfully: jobId=${jobId}; correlationId=${correlationId}`,
    );
  } catch (error) {
    if (claimed) {
      try {
        await repository.recordProcessingFailure(
          jobId,
          error instanceof Error ? error.message : String(error),
          maximumAttempts,
          claimToken,
        );
      } catch (statusError) {
        structuredLogger.error(
          `Unable to record processing failure for ${jobId}`,
          statusError instanceof Error
            ? statusError.stack
            : String(statusError),
        );
      }
    }
    structuredLogger.error(
      `Processing failed for jobId=${jobId}; correlationId=${correlationId}`,
      error instanceof Error ? error.stack : String(error),
    );
    throw error;
  }
}
