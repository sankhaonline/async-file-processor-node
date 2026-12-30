import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MulterError } from 'multer';
import { describe, expect, it, vi } from 'vitest';
import { ApiExceptionFilter } from './api-exception.filter';

function filterContext() {
  const response = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
  };
  const request = { method: 'POST', url: '/files' };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;
  return { host, request, response };
}

describe('ApiExceptionFilter', () => {
  it.each([
    [
      new MulterError('LIMIT_FILE_SIZE'),
      413,
      'File exceeds the maximum upload size',
    ],
    [new MulterError('LIMIT_UNEXPECTED_FILE'), 400, 'Invalid multipart upload'],
    [
      new BadRequestException({ message: ['bad', 'request'] }),
      400,
      'bad,request',
    ],
    [new HttpException('plain response', 422), 422, 'plain response'],
    [new NotFoundException('missing'), 404, 'missing'],
  ])(
    'maps framework exceptions to safe responses',
    (exception, status, message) => {
      const context = filterContext();

      new ApiExceptionFilter().catch(exception, context.host);

      expect(context.response.status).toHaveBeenCalledWith(status);
      expect(context.response.json).toHaveBeenCalledWith(
        expect.objectContaining({ status, message }),
      );
      expect(context.request.method).toBe('POST');
    },
  );

  it.each([new Error('private detail'), 'unexpected value'])(
    'returns a generic server error for unhandled failures',
    (exception) => {
      const context = filterContext();

      new ApiExceptionFilter().catch(exception, context.host);

      expect(context.response.status).toHaveBeenCalledWith(500);
      expect(context.response.json).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 500,
          message: 'An unexpected error occurred',
        }),
      );
    },
  );
});
