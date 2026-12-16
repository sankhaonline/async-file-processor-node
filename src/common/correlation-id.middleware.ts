import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const VALID_CORRELATION_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveCorrelationId(
  suppliedValue: string | undefined,
): string {
  const candidate = suppliedValue?.trim() ?? '';
  return VALID_CORRELATION_ID.test(candidate) ? candidate : randomUUID();
}

export class CorrelationIdMiddleware {
  use(
    this: void,
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    const header = request.header('X-Correlation-Id');
    const correlationId = resolveCorrelationId(header);
    response.setHeader('X-Correlation-Id', correlationId);
    response.locals.correlationId = correlationId;
    next();
  }
}
