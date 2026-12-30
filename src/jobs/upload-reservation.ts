import {
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { configuredResourceName } from '../common/resource-config';
import { DynamoJobRepository } from './dynamo-job.repository';
import type { JobRecord } from './job.types';

export class UploadReservation {
  private readonly bucketName = configuredResourceName(
    process.env.APP_S3_BUCKET?.trim() || process.env.S3_BUCKET?.trim(),
    'APP_S3_BUCKET',
    'async-file-processor-dev-uploads',
  );

  constructor(
    private readonly repository: DynamoJobRepository,
    private readonly s3: S3Client,
  ) {}

  async reconcile(job: JobRecord): Promise<JobRecord> {
    const deadline = job.uploadReservationUntilEpochSeconds;
    if (
      job.status !== 'PENDING' ||
      deadline === undefined ||
      deadline > Math.floor(Date.now() / 1000)
    )
      return job;

    let missing = false;
    let objectVersionId: string | undefined;
    try {
      const head = await this.s3.send(
        new HeadObjectCommand({
          Bucket: this.bucketName,
          Key: `${job.jobId}/${job.fileName}`,
        }),
      );
      objectVersionId = head.VersionId ?? job.objectVersionId;
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('$metadata' in error) ||
        typeof error.$metadata !== 'object' ||
        error.$metadata === null ||
        !('httpStatusCode' in error.$metadata) ||
        error.$metadata.httpStatusCode !== 404
      )
        throw error;
      missing = true;
    }
    if (!missing) {
      await this.publishLocalProcessingEvent(
        `${job.jobId}/${job.fileName}`,
        objectVersionId,
      );
    } else if (job.multipartUploadId) {
      try {
        await this.s3.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucketName,
            Key: `${job.jobId}/${job.fileName}`,
            UploadId: job.multipartUploadId,
          }),
        );
      } catch (error) {
        if (!this.isNotFound(error)) throw error;
      }
    }
    if (objectVersionId) {
      await this.repository.resolveExpiredUpload(
        job.jobId,
        deadline,
        missing,
        job.retryCount,
        objectVersionId,
      );
    } else {
      await this.repository.resolveExpiredUpload(
        job.jobId,
        deadline,
        missing,
        job.retryCount,
      );
    }
    const current = await this.repository.findById(job.jobId);
    if (!current) throw new Error(`Job not found: ${job.jobId}`);
    return current;
  }

  async publishLocalProcessingEvent(
    objectKey: string,
    versionId?: string,
  ): Promise<void> {
    const endpoint = process.env.LOCAL_PROCESSING_EVENT_ENDPOINT;
    if (!endpoint?.trim()) return;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        Records: [
          {
            eventVersion: '2.1',
            eventSource: 'aws:s3',
            awsRegion: process.env.AWS_REGION ?? 'eu-central-1',
            eventTime: new Date().toISOString(),
            eventName: 'ObjectCreated:Put',
            s3: {
              s3SchemaVersion: '1.0',
              bucket: {
                name: this.bucketName,
                arn: `arn:aws:s3:::${this.bucketName}`,
              },
              object: {
                key: encodeURIComponent(objectKey),
                ...(versionId ? { versionId } : {}),
              },
            },
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error(
        `Local processor event endpoint returned HTTP ${response.status}`,
      );
    }
  }

  private isNotFound(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      '$metadata' in error &&
      typeof error.$metadata === 'object' &&
      error.$metadata !== null &&
      'httpStatusCode' in error.$metadata &&
      error.$metadata.httpStatusCode === 404
    );
  }
}
