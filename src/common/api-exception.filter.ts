import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MulterError } from 'multer';

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();
    let status = 500;
    let message = 'An unexpected error occurred';

    if (exception instanceof MulterError) {
      status = exception.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      message =
        status === 413
          ? 'File exceeds the maximum upload size'
          : 'Invalid multipart upload';
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message =
        typeof body === 'string'
          ? body
          : typeof body === 'object' && body !== null && 'message' in body
            ? String(body.message)
            : exception.message;
    }

    if (status >= 500) {
      this.logger.error(
        `Request failed: ${request.method} ${request.url}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    response.status(status).json({
      timestamp: new Date().toISOString(),
      status,
      message,
    });
  }
}
