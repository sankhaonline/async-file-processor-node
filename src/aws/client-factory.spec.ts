import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDynamoDocumentClient, createS3Client } from './client-factory';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('AWS client factory', () => {
  it('creates clients with the deployed AWS defaults', () => {
    vi.stubEnv('AWS_REGION', 'eu-central-1');
    vi.stubEnv('DYNAMODB_ENDPOINT', '');
    vi.stubEnv('S3_ENDPOINT', '');

    const dynamo = createDynamoDocumentClient();
    const s3 = createS3Client();

    expect(typeof dynamo.send).toBe('function');
    expect(typeof s3.send).toBe('function');
    dynamo.destroy();
    s3.destroy();
  });

  it('creates clients for local AWS-compatible endpoints', () => {
    vi.stubEnv('DYNAMODB_ENDPOINT', 'http://localhost:8000');
    vi.stubEnv('S3_ENDPOINT', 'http://localhost:9090');

    const dynamo = createDynamoDocumentClient();
    const s3 = createS3Client();

    expect(typeof dynamo.send).toBe('function');
    expect(typeof s3.send).toBe('function');
    dynamo.destroy();
    s3.destroy();
  });
});
