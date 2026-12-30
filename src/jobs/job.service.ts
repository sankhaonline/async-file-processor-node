import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { S3Client } from '@aws-sdk/client-s3';
import { S3_CLIENT } from '../aws/tokens';
import { DynamoJobRepository } from './dynamo-job.repository';
import { UploadReservation } from './upload-reservation';

@Injectable()
export class JobService {
  private readonly maximumAttempts =
    Number(process.env.MAXIMUM_RETRIES ?? 2) + 1;

  private readonly reservation: UploadReservation;

  constructor(
    private readonly repository: DynamoJobRepository,
    @Inject(S3_CLIENT) s3: S3Client,
  ) {
    this.reservation = new UploadReservation(repository, s3);
  }

  async getJob(jobId: string, ownerId: string) {
    if (!ownerId) throw new Error('Authenticated owner is required');
    let job = await this.repository.findById(jobId);
    if (!job || job.ownerId !== ownerId) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }

    job = await this.reservation.reconcile(job);
    const now = Math.floor(Date.now() / 1000);
    if (
      job.status === 'PROCESSING' &&
      job.retryCount >= this.maximumAttempts &&
      (job.processingLeaseUntilEpochSeconds === undefined ||
        job.processingLeaseUntilEpochSeconds <= now)
    ) {
      await this.repository.failExpiredProcessing(
        jobId,
        now,
        this.maximumAttempts,
      );
      job = await this.repository.findById(jobId);
      if (!job || job.ownerId !== ownerId) {
        throw new NotFoundException(`Job not found: ${jobId}`);
      }
    }

    return {
      jobId: job.jobId,
      status: job.status,
      result: job.resultJson ? (JSON.parse(job.resultJson) as unknown) : null,
      errorMessage: job.errorMessage ?? null,
    };
  }
}
