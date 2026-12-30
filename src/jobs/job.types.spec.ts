import { describe, expect, it } from 'vitest';
import { JOB_STATUSES } from './job.types';

describe('job status contract', () => {
  it('declares every persisted job status', () => {
    expect(JOB_STATUSES).toEqual(['PENDING', 'PROCESSING', 'DONE', 'FAILED']);
  });
});
