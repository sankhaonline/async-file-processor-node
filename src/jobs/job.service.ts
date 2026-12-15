import { Injectable, NotFoundException } from '@nestjs/common';
import { DynamoJobRepository } from './dynamo-job.repository';

@Injectable()
export class JobService {
  private readonly maximumAttempts =
    Number(process.env.MAXIMUM_RETRIES ?? 2) + 1;

  constructor(private readonly repository: DynamoJobRepository) {}

  async getJob(jobId: string) {
    let job = await this.repository.findById(jobId);
    if (!job) {
      throw new NotFoundException(`Job not found: ${jobId}`);
    }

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
      if (!job) {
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
