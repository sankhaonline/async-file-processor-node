import { describe, expect, it, vi } from 'vitest';
import {
  CorrelationIdMiddleware,
  resolveCorrelationId,
} from './correlation-id.middleware';

describe('resolveCorrelationId', () => {
  it('preserves a trimmed safe correlation ID', () => {
    expect(resolveCorrelationId(' upstream.request-17 ')).toBe(
      'upstream.request-17',
    );
  });

  it.each(['bad\r\nheader', 'x'.repeat(129)])(
    'replaces invalid correlation IDs',
    (value) => {
      expect(resolveCorrelationId(value)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    },
  );

  it('sets the response and local correlation id before continuing', () => {
    const request = { header: vi.fn().mockReturnValue('request-17') };
    const response = {
      setHeader: vi.fn(),
      locals: {},
    };
    const next = vi.fn();

    new CorrelationIdMiddleware().use(
      request as never,
      response as never,
      next,
    );

    expect(response.setHeader).toHaveBeenCalledWith(
      'X-Correlation-Id',
      'request-17',
    );
    expect(response.locals).toEqual({ correlationId: 'request-17' });
    expect(next).toHaveBeenCalledOnce();
  });
});
