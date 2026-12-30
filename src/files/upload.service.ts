import { S3_CLIENT } from '../aws/tokens';
import { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import type { JobRecord } from '../jobs/job.types';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  PutObjectCommand,
  S3Client,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { FileValidationService } from './file-validation.service';
import { configuredResourceName } from '../common/resource-config';
import { UploadReservation } from '../jobs/upload-reservation';

export interface UploadResponse {
  jobId: string;
  status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
  correlationId: string;
}

@Injectable()
export class UploadService {
  private static readonly maxIdempotencyKeyLength = 200;

  private readonly logger = new Logger(UploadService.name);
  private readonly reservation: UploadReservation;
  private readonly bucketName = configuredResourceName(
    process.env.APP_S3_BUCKET?.trim() || process.env.S3_BUCKET?.trim(),
    'APP_S3_BUCKET',
    'async-file-processor-dev-uploads',
  );

  constructor(
    @Inject(S3_CLIENT) private readonly s3: S3Client,
    private readonly repository: DynamoJobRepository,
    private readonly validator: FileValidationService,
  ) {
    this.reservation = new UploadReservation(repository, s3);
  }

  async upload(
    file: Express.Multer.File | undefined,
    idempotencyKey: string | undefined,
    correlationId: string,
    ownerId: string,
  ): Promise<UploadResponse> {
    if (!ownerId) throw new Error('Authenticated owner is required');
    this.validator.validate(file);
    this.validateIdempotencyKey(idempotencyKey);

    const jobId = randomUUID();
    const objectKey = `${jobId}/${file.originalname}`;
    const now = new Date().toISOString();
    const reservationDeadline = Math.floor(Date.now() / 1000) + 300;
    const retentionDays = this.positiveIntegerEnvironment(
      'APP_RETENTION_DAYS',
      30,
    );
    const job: JobRecord = {
      PK: `JOB#${jobId}`,
      SK: 'METADATA',
      jobId,
      fileName: file.originalname,
      correlationId,
      ownerId,
      ...(idempotencyKey?.trim() ? { idempotencyKey } : {}),
      status: 'PENDING',
      createdAt: now,
      updatedAt: now,
      retryCount: 0,
      uploadReservationUntilEpochSeconds: reservationDeadline,
      fileSizeBytes: file.size,
      uploadMode: 'DIRECT',
      expiresAtEpochSeconds:
        Math.floor(Date.now() / 1000) + retentionDays * 24 * 60 * 60,
    };

    let persisted = false;
    let uploaded = false;
    let uploadedVersionId: string | undefined;
    try {
      if (job.idempotencyKey) {
        let existing = await this.repository.saveWithIdempotency(job);
        if (existing) {
          if (existing.ownerId !== ownerId) {
            throw new Error('Idempotency mapping owner mismatch');
          }
          existing = await this.reservation.reconcile(existing);
          if (existing.status === 'FAILED') {
            throw new ConflictException(
              'This idempotency key belongs to a failed upload. Retry to start a new upload attempt.',
            );
          }
          if (
            existing.status === 'PENDING' &&
            existing.uploadReservationUntilEpochSeconds !== undefined
          ) {
            throw new ServiceUnavailableException(
              'Upload is still being prepared. Retry with the same idempotency key.',
            );
          }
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

      const uploadResult = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: objectKey,
          Body: file.buffer,
          ContentType: file.mimetype || undefined,
        }),
      );
      uploadedVersionId = uploadResult.VersionId;
      uploaded = true;

      if (
        !(await this.repository.finishUploadReservation(
          jobId,
          reservationDeadline,
          uploadedVersionId,
        ))
      ) {
        const current = await this.repository.findById(jobId);
        if (
          !current ||
          current.status === 'FAILED' ||
          (current.status === 'PENDING' &&
            current.uploadReservationUntilEpochSeconds !== undefined)
        ) {
          throw new Error(
            'Upload reservation expired before the upload completed',
          );
        }
      }
      await this.reservation.publishLocalProcessingEvent(
        objectKey,
        uploadedVersionId,
      );
      return { jobId, status: 'PENDING', correlationId };
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      this.logger.error(
        `Upload failed for job ${jobId}; correlationId=${correlationId}`,
        error instanceof Error ? error.stack : String(error),
      );
      if (persisted) {
        await this.rollback(job, objectKey, uploaded, uploadedVersionId, error);
      }
      throw new InternalServerErrorException('File upload failed', {
        cause: error,
      });
    }
  }

  private async rollback(
    job: JobRecord,
    objectKey: string,
    uploaded: boolean,
    uploadedVersionId: string | undefined,
    originalError: unknown,
  ): Promise<void> {
    let failed = false;
    try {
      const message =
        originalError instanceof Error
          ? originalError.message
          : 'File upload failed';
      failed = await this.repository.markFailedAfterUploadError(
        job.jobId,
        message,
      );
    } catch (statusError) {
      this.logger.error(
        `Unable to mark job ${job.jobId} as FAILED`,
        statusError instanceof Error ? statusError.stack : String(statusError),
      );
    }
    if (uploaded && failed) {
      try {
        await this.s3.send(
          new DeleteObjectCommand({
            Bucket: this.bucketName,
            Key: objectKey,
            VersionId: uploadedVersionId,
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
  }

  private positiveIntegerEnvironment(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') {
      return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
    return parsed;
  }

  private validateIdempotencyKey(idempotencyKey: string | undefined): void {
    if (
      idempotencyKey !== undefined &&
      idempotencyKey.length > UploadService.maxIdempotencyKeyLength
    ) {
      throw new BadRequestException(
        `X-Idempotency-Key must not exceed ${UploadService.maxIdempotencyKeyLength} characters`,
      );
    }
  }
}
