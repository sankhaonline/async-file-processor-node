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
      ownerId: 'owner-1',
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
    expect(upload).toHaveBeenCalledWith(file, 'retry-key', 'corr-1', 'owner-1');
  });

  it('creates a correlation id if middleware locals are absent', async () => {
    const upload = vi.fn();
    const service = { upload } as unknown as UploadService;
    const request = { ownerId: 'owner-1' } as Request;

    await new FilesController(service).upload(undefined, undefined, request);

    expect(upload).toHaveBeenCalledWith(
      undefined,
      undefined,
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      ),
      'owner-1',
    );
  });

  it('passes multipart lifecycle requests with the authenticated owner', async () => {
    const initiate = vi.fn().mockResolvedValue({ jobId: 'multipart-1' });
    const signParts = vi.fn().mockResolvedValue({ parts: [] });
    const complete = vi.fn().mockResolvedValue({ jobId: 'multipart-1' });
    const abort = vi.fn().mockResolvedValue(undefined);
    const multipart = { initiate, signParts, complete, abort } as never;
    const controller = new FilesController({} as UploadService, multipart);
    const request = {
      ownerId: 'owner-1',
      res: { locals: { correlationId: 'corr-2' } },
    } as unknown as Request;

    await controller.initiateMultipart(
      { fileName: 'input.csv', fileSizeBytes: 10_000_000 },
      'retry',
      request,
    );
    await controller.signMultipartParts(
      'multipart-1',
      { partNumbers: [1] },
      request,
    );
    await controller.completeMultipart(
      'multipart-1',
      { parts: [{ partNumber: 1, eTag: 'etag' }] },
      request,
    );
    await controller.abortMultipart('multipart-1', request);

    expect(initiate).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: 'input.csv' }),
      'retry',
      'corr-2',
      'owner-1',
    );
    expect(signParts).toHaveBeenCalledWith('multipart-1', [1], 'owner-1');
    expect(abort).toHaveBeenCalledWith('multipart-1', 'owner-1');
  });
});
