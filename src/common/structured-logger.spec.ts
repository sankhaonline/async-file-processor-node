import { afterEach, describe, expect, it, vi } from 'vitest';
import { structuredLogger } from './structured-logger';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('structuredLogger', () => {
  it('writes JSON entries at each level and includes optional details', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    structuredLogger.log('ready');
    structuredLogger.warn('slow');
    structuredLogger.error('failed', 'stack');
    structuredLogger.error('failed without details');

    expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({
      level: 'INFO',
      message: 'ready',
    });
    expect(JSON.parse(warn.mock.calls[0]?.[0] as string)).toEqual({
      level: 'WARN',
      message: 'slow',
    });
    expect(JSON.parse(error.mock.calls[0]?.[0] as string)).toEqual({
      level: 'ERROR',
      message: 'failed',
      details: 'stack',
    });
    expect(JSON.parse(error.mock.calls[1]?.[0] as string)).toEqual({
      level: 'ERROR',
      message: 'failed without details',
    });
  });
});
