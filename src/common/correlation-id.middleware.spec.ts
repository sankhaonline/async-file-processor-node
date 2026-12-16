import { describe, expect, it } from 'vitest';
import { resolveCorrelationId } from './correlation-id.middleware';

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
});
