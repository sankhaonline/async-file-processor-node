import { describe, expect, it } from 'vitest';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  it('reports the service as up', () => {
    expect(new HealthController().health()).toEqual({ status: 'UP' });
  });
});
