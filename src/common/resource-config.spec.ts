import { afterEach, describe, expect, it, vi } from 'vitest';
import { configuredResourceName } from './resource-config';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('configuredResourceName', () => {
  it('uses the configured value', () => {
    expect(configuredResourceName(' bucket ', 'APP_S3_BUCKET', 'local')).toBe(
      'bucket',
    );
  });

  it('keeps local defaults outside production', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(configuredResourceName(undefined, 'APP_S3_BUCKET', 'local')).toBe(
      'local',
    );
  });

  it('fails fast when a production resource is missing', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(() =>
      configuredResourceName(undefined, 'APP_S3_BUCKET', 'local'),
    ).toThrow('APP_S3_BUCKET is required in production');
  });

  it('requires resource names in a Lambda runtime', () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('AWS_LAMBDA_FUNCTION_NAME', 'processor');
    expect(() =>
      configuredResourceName(undefined, 'APP_DYNAMODB_TABLE_NAME', 'local'),
    ).toThrow('APP_DYNAMODB_TABLE_NAME is required in production');
  });
});
