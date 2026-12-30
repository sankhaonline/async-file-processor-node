import { describe, expect, it, vi } from 'vitest';
import type { JobService } from './job.service';
import { JobsController } from './jobs.controller';
import type { AuthenticatedRequest } from '../auth/oidc.guard';

describe('JobsController', () => {
  it('returns the requested job status', async () => {
    const getJob = vi.fn().mockResolvedValue({
      jobId: 'job-1',
      status: 'DONE',
      result: { fileType: 'TEXT' },
      errorMessage: null,
    });
    const controller = new JobsController({
      getJob,
    } as unknown as JobService);

    const request = { ownerId: 'owner-1' } as AuthenticatedRequest;
    await expect(controller.getJob('job-1', request)).resolves.toEqual({
      jobId: 'job-1',
      status: 'DONE',
      result: { fileType: 'TEXT' },
      errorMessage: null,
    });
    expect(getJob).toHaveBeenCalledWith('job-1', 'owner-1');
  });
});
