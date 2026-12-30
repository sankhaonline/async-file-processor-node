import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { S3_CLIENT } from '../aws/tokens';
import { configuredResourceName } from '../common/resource-config';
import { DynamoJobRepository } from '../jobs/dynamo-job.repository';
import type { JobRecord } from '../jobs/job.types';
import { UploadReservation } from '../jobs/upload-reservation';
import { FileValidationService } from './file-validation.service';
import {
  DIRECT_UPLOAD_MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILE_SIZE_BYTES,
  MULTIPART_PART_SIZE_BYTES,
  PRESIGNED_UPLOAD_EXPIRY_SECONDS,
} from './upload-multipart';
import type {
  MultipartCompletedPart,
  MultipartInitiateRequest,
  MultipartInitiateResponse,
  MultipartSignPartsResponse,
} from './multipart-upload.types';

@Injectable()
export class MultipartUploadService {
  private static readonly maxIdempotencyKeyLength = 200;
  private readonly logger = new Logger(MultipartUploadService.name);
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

  async initiate(
    request: MultipartInitiateRequest,
    idempotencyKey: string | undefined,
    correlationId: string,
    ownerId: string,
  ): Promise<MultipartInitiateResponse> {
    if (!ownerId) throw new Error('Authenticated owner is required');
    if (
      !request ||
      typeof request.fileName !== 'string' ||
      typeof request.fileSizeBytes !== 'number' ||
      (request.contentType !== undefined &&
        typeof request.contentType !== 'string')
    ) {
      throw new BadRequestException(
        'fileName and fileSizeBytes are required; contentType must be a string when supplied',
      );
    }
    this.validateIdempotencyKey(idempotencyKey);
    this.validator.validateMetadata(
      request.fileName,
      request.fileSizeBytes,
      request.contentType,
      MAX_UPLOAD_FILE_SIZE_BYTES,
      DIRECT_UPLOAD_MAX_FILE_SIZE_BYTES,
    );
    const partSizeBytes = MULTIPART_PART_SIZE_BYTES;
    const totalParts = Math.ceil(request.fileSizeBytes / partSizeBytes);
    const jobId = randomUUID();
    const objectKey = `${jobId}/${request.fileName}`;
    const now = new Date().toISOString();
    const sessionSeconds = this.positiveIntegerEnvironment(
      'APP_MULTIPART_SESSION_SECONDS',
      24 * 60 * 60,
    );
    const deadline = Math.floor(Date.now() / 1000) + sessionSeconds;
    const retentionDays = this.positiveIntegerEnvironment(
      'APP_RETENTION_DAYS',
      30,
    );
    const job: JobRecord = {
      PK: `JOB#${jobId}`,
      SK: 'METADATA',
      jobId,
      fileName: request.fileName,
      correlationId,
      ownerId,
      ...(idempotencyKey?.trim() ? { idempotencyKey } : {}),
      ...(request.contentType ? { contentType: request.contentType } : {}),
      status: 'PENDING',
      createdAt: now,
      updatedAt: now,
      retryCount: 0,
      fileSizeBytes: request.fileSizeBytes,
      uploadMode: 'MULTIPART',
      multipartPartSizeBytes: partSizeBytes,
      multipartTotalParts: totalParts,
      uploadReservationUntilEpochSeconds: deadline,
      expiresAtEpochSeconds:
        Math.floor(Date.now() / 1000) + retentionDays * 24 * 60 * 60,
    };

    let persisted = false;
    let uploadId: string | undefined;
    try {
      const existing = job.idempotencyKey
        ? await this.repository.saveWithIdempotency(job)
        : undefined;
      if (existing) {
        return this.existingUpload(
          await this.reservation.reconcile(existing),
          ownerId,
        );
      }
      if (!job.idempotencyKey) await this.repository.save(job);
      persisted = true;

      const created = await this.s3.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucketName,
          Key: objectKey,
          ContentType: request.contentType,
        }),
      );
      uploadId = created.UploadId;
      if (!uploadId) throw new Error('S3 did not return a multipart upload ID');
      if (
        !(await this.repository.attachMultipartUpload(
          jobId,
          uploadId,
          partSizeBytes,
          deadline,
        ))
      ) {
        throw new Error('Multipart upload reservation is no longer active');
      }
      return {
        jobId,
        status: 'PENDING',
        correlationId,
        partSizeBytes,
        totalParts,
        expiresInSeconds: sessionSeconds,
      };
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof ServiceUnavailableException
      ) {
        throw error;
      }
      if (persisted) {
        if (uploadId) {
          await this.bestEffortAbort(objectKey, uploadId);
        }
        await this.repository
          .markFailedAfterUploadError(
            jobId,
            error instanceof Error ? error.message : String(error),
          )
          .catch((statusError: unknown) => {
            this.logger.error(
              `Unable to fail multipart upload ${jobId}`,
              statusError instanceof Error
                ? statusError.stack
                : String(statusError),
            );
          });
      }
      throw new InternalServerErrorException('Multipart upload failed', {
        cause: error,
      });
    }
  }

  async signParts(
    jobId: string,
    partNumbers: number[],
    ownerId: string,
  ): Promise<MultipartSignPartsResponse> {
    const job = await this.activeOwnedJob(jobId, ownerId);
    if (!Array.isArray(partNumbers) || partNumbers.length === 0) {
      throw new BadRequestException('At least one part number is required');
    }
    if (
      partNumbers.length > 100 ||
      new Set(partNumbers).size !== partNumbers.length
    ) {
      throw new BadRequestException(
        'Part numbers must be unique and no more than 100 may be signed at once',
      );
    }
    for (const partNumber of partNumbers) {
      if (
        !Number.isSafeInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > (job.multipartTotalParts ?? 0)
      ) {
        throw new BadRequestException(
          'Part number is outside the upload range',
        );
      }
    }
    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => {
        const command = new UploadPartCommand({
          Bucket: this.bucketName,
          Key: `${job.jobId}/${job.fileName}`,
          UploadId: job.multipartUploadId,
          PartNumber: partNumber,
        });
        const url = await getSignedUrl(this.s3, command, {
          expiresIn: PRESIGNED_UPLOAD_EXPIRY_SECONDS,
        });
        return { partNumber, url };
      }),
    );
    return {
      jobId,
      expiresInSeconds: PRESIGNED_UPLOAD_EXPIRY_SECONDS,
      parts,
    };
  }

  async complete(
    jobId: string,
    parts: MultipartCompletedPart[],
    ownerId: string,
  ): Promise<{ jobId: string; status: 'PENDING'; correlationId: string }> {
    const job = await this.activeOwnedJob(jobId, ownerId);
    const expectedTotal = job.multipartTotalParts ?? 0;
    if (
      !Array.isArray(parts) ||
      parts.length !== expectedTotal ||
      parts.some(
        (part, index) =>
          part.partNumber !== index + 1 ||
          !Number.isSafeInteger(part.partNumber) ||
          typeof part.eTag !== 'string' ||
          part.eTag.trim().length === 0,
      )
    ) {
      throw new BadRequestException(
        'All multipart parts must be supplied once, in part-number order',
      );
    }
    const objectKey = `${job.jobId}/${job.fileName}`;
    let versionId: string | undefined;
    let completed = false;
    try {
      const result = await this.s3.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucketName,
          Key: objectKey,
          UploadId: job.multipartUploadId,
          MultipartUpload: {
            Parts: parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.eTag,
            })),
          },
        }),
      );
      versionId = result.VersionId;
      if (!versionId) {
        throw new Error('S3 did not return the completed object version');
      }
      completed = true;
      if (
        !(await this.repository.completeMultipartUpload(
          jobId,
          job.multipartUploadId!,
          versionId,
          job.uploadReservationUntilEpochSeconds!,
        ))
      ) {
        throw new Error('Multipart upload reservation is no longer active');
      }
      await this.reservation.publishLocalProcessingEvent(objectKey, versionId);
      return {
        jobId,
        status: 'PENDING',
        correlationId: job.correlationId,
      };
    } catch (error) {
      let failed = false;
      if (!completed) throw this.completionError(error);
      try {
        failed = await this.repository.markFailedAfterUploadError(
          jobId,
          error instanceof Error ? error.message : String(error),
        );
      } catch (statusError) {
        this.logger.error(
          `Unable to fail completed multipart upload ${jobId}`,
          statusError instanceof Error
            ? statusError.stack
            : String(statusError),
        );
      }
      if (failed) {
        try {
          await this.s3.send(
            new DeleteObjectCommand({
              Bucket: this.bucketName,
              Key: objectKey,
              VersionId: versionId,
            }),
          );
        } catch (deleteError) {
          this.logger.error(
            `Unable to remove completed multipart object ${jobId}`,
            deleteError instanceof Error
              ? deleteError.stack
              : String(deleteError),
          );
        }
      }
      throw this.completionError(error);
    }
  }

  async abort(jobId: string, ownerId: string): Promise<void> {
    const job = await this.activeOwnedJob(jobId, ownerId);
    await this.s3.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucketName,
        Key: `${job.jobId}/${job.fileName}`,
        UploadId: job.multipartUploadId,
      }),
    );
    if (
      !(await this.repository.abortMultipartUpload(
        jobId,
        job.multipartUploadId!,
        job.uploadReservationUntilEpochSeconds!,
      ))
    ) {
      throw new ConflictException('Multipart upload is no longer active');
    }
  }

  private existingUpload(
    job: JobRecord,
    ownerId: string,
  ): MultipartInitiateResponse {
    if (job.ownerId !== ownerId) {
      throw new Error('Idempotency mapping owner mismatch');
    }
    if (job.status === 'FAILED') {
      throw new ConflictException(
        'This idempotency key belongs to a failed upload. Use a new key.',
      );
    }
    if (
      job.uploadMode !== 'MULTIPART' ||
      !job.multipartPartSizeBytes ||
      !job.multipartTotalParts
    ) {
      throw new ConflictException(
        'This idempotency key belongs to a different upload mode',
      );
    }
    if (job.status === 'PENDING' && !job.multipartUploadId) {
      throw new ServiceUnavailableException(
        'Multipart upload is still being prepared. Retry with the same idempotency key.',
      );
    }
    return {
      jobId: job.jobId,
      status: job.status,
      correlationId: job.correlationId,
      partSizeBytes: job.multipartPartSizeBytes,
      totalParts: job.multipartTotalParts,
      expiresInSeconds: Math.max(
        0,
        (job.uploadReservationUntilEpochSeconds ?? 0) -
          Math.floor(Date.now() / 1000),
      ),
    };
  }

  private async activeOwnedJob(jobId: string, ownerId: string) {
    if (!ownerId) throw new Error('Authenticated owner is required');
    let job = await this.repository.findById(jobId);
    if (job && job.ownerId === ownerId) {
      job = await this.reservation.reconcile(job);
    }
    if (
      !job ||
      job.ownerId !== ownerId ||
      job.status !== 'PENDING' ||
      job.uploadMode !== 'MULTIPART' ||
      !job.multipartUploadId ||
      job.uploadReservationUntilEpochSeconds === undefined ||
      job.uploadReservationUntilEpochSeconds <= Math.floor(Date.now() / 1000)
    ) {
      throw new NotFoundException(
        `Active multipart upload not found: ${jobId}`,
      );
    }
    return job;
  }

  private async bestEffortAbort(objectKey: string, uploadId: string) {
    try {
      await this.s3.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucketName,
          Key: objectKey,
          UploadId: uploadId,
        }),
      );
    } catch (error) {
      this.logger.error(
        `Unable to abort multipart upload ${uploadId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private completionError(error: unknown): InternalServerErrorException {
    if (error instanceof InternalServerErrorException) return error;
    this.logger.error(
      'Multipart completion failed',
      error instanceof Error ? error.stack : String(error),
    );
    return new InternalServerErrorException(
      'Multipart upload completion failed',
      {
        cause: error,
      },
    );
  }

  private positiveIntegerEnvironment(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
    return parsed;
  }

  private validateIdempotencyKey(idempotencyKey: string | undefined): void {
    if (
      idempotencyKey !== undefined &&
      idempotencyKey.length > MultipartUploadService.maxIdempotencyKeyLength
    ) {
      throw new BadRequestException(
        `X-Idempotency-Key must not exceed ${MultipartUploadService.maxIdempotencyKeyLength} characters`,
      );
    }
  }
}
