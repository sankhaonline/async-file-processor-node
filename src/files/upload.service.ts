import { S3_CLIENT } from '../aws/tokens';
import { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import type { JobRecord } from '../jobs/job.types';
import {
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import {
  PutObjectCommand,
  S3Client,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { FileValidationService } from './file-validation.service';

export interface UploadResponse {
  jobId: string;
  status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
  correlationId: string;
}

@Injectable()
export class UploadService {
  private readonly logger = new Logger(UploadService.name);
  private readonly bucketName =
    process.env.APP_S3_BUCKET ??
    process.env.S3_BUCKET ??
    'async-file-processor-dev-uploads';

  constructor(
    @Inject(S3_CLIENT) private readonly s3: S3Client,
    private readonly repository: DynamoJobRepository,
    private readonly validator: FileValidationService,
  ) {}

  async upload(
    file: Express.Multer.File | undefined,
    idempotencyKey: string | undefined,
    correlationId: string,
  ): Promise<UploadResponse> {
    this.validator.validate(file);

    const jobId = randomUUID();
    const objectKey = `${jobId}/${file.originalname}`;
    const now = new Date().toISOString();
    const job: JobRecord = {
      PK: `JOB#${jobId}`,
      SK: 'METADATA',
      jobId,
      fileName: file.originalname,
      correlationId,
      ...(idempotencyKey?.trim() ? { idempotencyKey } : {}),
      status: 'PENDING',
      createdAt: now,
      updatedAt: now,
      retryCount: 0,
      fileSizeBytes: file.size,
    };

    let persisted = false;
    let uploaded = false;
    try {
      if (job.idempotencyKey) {
        const existing = await this.repository.saveWithIdempotency(job);
        if (existing) {
          this.logger.log(
            `Duplicate upload prevented; returning existing job ${existing.jobId}; correlationId=${existing.correlationId}`,
          );
          return {
            jobId: existing.jobId,
            status: existing.status,
            correlationId: existing.correlationId,
          };
        }
      } else {
        await this.repository.save(job);
      }
      persisted = true;

      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: objectKey,
          Body: file.buffer,
          ContentType: file.mimetype || undefined,
        }),
      );
      uploaded = true;

      await this.publishLocalProcessingEvent(objectKey);
      return { jobId, status: 'PENDING', correlationId };
    } catch (error) {
      this.logger.error(
        `Upload failed for job ${jobId}; correlationId=${correlationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      if (persisted) {
        await this.rollback(job, objectKey, uploaded, error);
      }
      throw new InternalServerErrorException('File upload failed', {
        cause: error,
      });
    }
  }

  private async publishLocalProcessingEvent(objectKey: string): Promise<void> {
    const endpoint = process.env.LOCAL_PROCESSING_EVENT_ENDPOINT;
    if (!endpoint?.trim()) {
      return;
    }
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
              object: { key: encodeURIComponent(objectKey) },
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

  private async rollback(
    job: JobRecord,
    objectKey: string,
    uploaded: boolean,
    originalError: unknown,
  ): Promise<void> {
    if (uploaded) {
      try {
        await this.s3.send(
          new DeleteObjectCommand({
            Bucket: this.bucketName,
            Key: objectKey,
          }),
        );
      } catch (rollbackError) {
        this.logger.error(
          `Unable to remove uploaded object for job ${job.jobId}`,
          rollbackError instanceof Error
            ? rollbackError.stack
            : String(rollbackError),
        );
      }
    }
    try {
      const message =
        originalError instanceof Error
          ? originalError.message
          : 'File upload failed';
      await this.repository.markFailedAfterUploadError(job.jobId, message);
    } catch (statusError) {
      this.logger.error(
        `Unable to mark job ${job.jobId} as FAILED`,
        statusError instanceof Error ? statusError.stack : String(statusError),
      );
    }
  }
}
