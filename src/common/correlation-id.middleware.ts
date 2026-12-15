import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export class CorrelationIdMiddleware {
  use(
    this: void,
    request: Request,
    response: Response,
    next: NextFunction,
  ): void {
    const header = request.header('X-Correlation-Id');
    const correlationId = header?.trim() || randomUUID();
    response.setHeader('X-Correlation-Id', correlationId);
    response.locals.correlationId = correlationId;
    next();
  }
}
