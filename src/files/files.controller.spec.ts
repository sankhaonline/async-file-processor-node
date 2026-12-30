import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { FilesController } from './files.controller';
import type { UploadService } from './upload.service';

describe('FilesController', () => {
  it('passes the multipart file, idempotency key, and middleware correlation id', async () => {
    const upload = vi.fn().mockResolvedValue({
      jobId: 'job-1',
      status: 'PENDING',
      correlationId: 'corr-1',
    });
    const service = { upload } as unknown as UploadService;
    const file = { originalname: 'sample.txt' } as Express.Multer.File;
    const request = {
      res: { locals: { correlationId: 'corr-1' } },
    } as unknown as Request;

    const response = await new FilesController(service).upload(
      file,
      'retry-key',
      request,
    );

    expect(response).toEqual({
      jobId: 'job-1',
      status: 'PENDING',
      correlationId: 'corr-1',
    });
    expect(upload).toHaveBeenCalledWith(file, 'retry-key', 'corr-1');
  });

  it('creates a correlation id if middleware locals are absent', async () => {
    const upload = vi.fn();
    const service = { upload } as unknown as UploadService;
    const request = {} as Request;

    await new FilesController(service).upload(undefined, undefined, request);

    expect(upload).toHaveBeenCalledWith(
      undefined,
      undefined,
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      ),
    );
  });
});
