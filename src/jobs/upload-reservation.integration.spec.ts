import { randomUUID } from 'node:crypto';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FileValidationService } from '../files/file-validation.service';
import { UploadService } from '../files/upload.service';
import { DynamoJobRepository } from './dynamo-job.repository';
import { JobService } from './job.service';
import type { JobRecord } from './job.types';
import type { Express } from 'express';

describe.skipIf(process.env.UPLOAD_INTEGRATION_TEST !== 'true')(
  'upload recovery with local AWS emulators',
  () => {
    const suffix = randomUUID();
    const tableName = `fp-test-${suffix}`;
    const bucketName = `fp-test-${suffix}`;
    const objectKeys: string[] = [];
    let dynamo: DynamoDBDocumentClient;
    let s3: S3Client;
    let repository: DynamoJobRepository;
    let jobs: JobService;
    let uploads: UploadService;
    let tableCreated = false;
    let bucketCreated = false;

    beforeAll(async () => {
      const localEndpoint = (name: string): string => {
        const value = process.env[name];
        if (!value) throw new Error(`${name} is required`);
        const url = new URL(value);
        if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
          throw new Error(`${name} must point to a local emulator`);
        }
        return value;
      };
      const credentials = { accessKeyId: 'test', secretAccessKey: 'test' };
      dynamo = DynamoDBDocumentClient.from(
        new DynamoDBClient({
          region: 'eu-central-1',
          credentials,
          endpoint: localEndpoint('DYNAMODB_ENDPOINT'),
        }),
      );
      s3 = new S3Client({
        region: 'eu-central-1',
        credentials,
        endpoint: localEndpoint('S3_ENDPOINT'),
        forcePathStyle: true,
      });
      await dynamo.send(
        new CreateTableCommand({
          TableName: tableName,
          AttributeDefinitions: [
            { AttributeName: 'PK', AttributeType: 'S' },
            { AttributeName: 'SK', AttributeType: 'S' },
          ],
          KeySchema: [
            { AttributeName: 'PK', KeyType: 'HASH' },
            { AttributeName: 'SK', KeyType: 'RANGE' },
          ],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
      tableCreated = true;
      await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
      bucketCreated = true;
      vi.stubEnv('APP_DYNAMODB_TABLE_NAME', tableName);
      vi.stubEnv('APP_S3_BUCKET', bucketName);
      vi.stubEnv('LOCAL_PROCESSING_EVENT_ENDPOINT', '');
      repository = new DynamoJobRepository(dynamo);
      jobs = new JobService(repository, s3);
      uploads = new UploadService(s3, repository, new FileValidationService());
    }, 30_000);

    afterAll(async () => {
      try {
        if (bucketCreated) {
          for (const Key of objectKeys) {
            await s3.send(new DeleteObjectCommand({ Bucket: bucketName, Key }));
          }
          await s3.send(new DeleteBucketCommand({ Bucket: bucketName }));
        }
      } finally {
        try {
          if (tableCreated) {
            await dynamo.send(new DeleteTableCommand({ TableName: tableName }));
          }
        } finally {
          s3?.destroy();
          dynamo?.destroy();
          vi.unstubAllEnvs();
        }
      }
    }, 30_000);

    function reserved(id: string, deadline: number): JobRecord {
      const now = new Date().toISOString();
      return {
        PK: `JOB#${id}`,
        SK: 'METADATA',
        jobId: id,
        fileName: 'input.txt',
        correlationId: 'integration',
        ownerId: 'owner-1',
        status: 'PENDING',
        createdAt: now,
        updatedAt: now,
        retryCount: 0,
        fileSizeBytes: 4,
        uploadReservationUntilEpochSeconds: deadline,
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + 3600,
      };
    }

    it('reconciles missing and present objects and retries active uploads safely', async () => {
      const deadline = Math.floor(Date.now() / 1000) - 1;
      await repository.save(reserved('missing', deadline));
      expect((await jobs.getJob('missing', 'owner-1')).status).toBe('FAILED');
      await repository.save(reserved('present', deadline));
      const Key = 'present/input.txt';
      await s3.send(
        new PutObjectCommand({ Bucket: bucketName, Key, Body: 'test' }),
      );
      objectKeys.push(Key);
      expect((await jobs.getJob('present', 'owner-1')).status).toBe('PENDING');
      expect(
        (await repository.findById('present'))
          ?.uploadReservationUntilEpochSeconds,
      ).toBeUndefined();

      const active = {
        ...reserved('active', deadline + 301),
        idempotencyKey: 'integration-key',
      };
      await repository.saveWithIdempotency(active);
      const buffer = Buffer.from('test');
      const file: Express.Multer.File = {
        fieldname: 'file',
        originalname: 'input.txt',
        encoding: '7bit',
        mimetype: 'text/plain',
        size: buffer.length,
        destination: '',
        filename: '',
        path: '',
        buffer,
        stream: undefined as never,
      };
      await expect(
        uploads.upload(file, 'integration-key', 'integration', 'owner-1'),
      ).rejects.toMatchObject({ status: 503 });
    });

    it('fences stale reconciliation and processing claims', async () => {
      const deadline = Math.floor(Date.now() / 1000) - 1;
      await repository.save(reserved('race', deadline));
      expect(await repository.claimForProcessing('race', 3, 70, 'first')).toBe(
        'CLAIMED',
      );
      await repository.recordProcessingFailure('race', 'temporary', 3, 'first');
      expect(
        await repository.resolveExpiredUpload('race', deadline, true, 0),
      ).toBe(false);
      expect((await repository.findById('race'))?.status).toBe('PENDING');
      expect(await repository.claimForProcessing('race', 3, 70, 'old')).toBe(
        'CLAIMED',
      );
      await dynamo.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: 'JOB#race', SK: 'METADATA' },
          UpdateExpression: 'SET #lease = :expired',
          ExpressionAttributeNames: {
            '#lease': 'processingLeaseUntilEpochSeconds',
          },
          ExpressionAttributeValues: { ':expired': 0 },
        }),
      );
      expect(await repository.claimForProcessing('race', 3, 70, 'new')).toBe(
        'CLAIMED',
      );
      await expect(
        repository.markDone('race', { fileType: 'TEXT', metrics: {} }, 'old'),
      ).rejects.toMatchObject({ name: 'ConditionalCheckFailedException' });
      await repository.markDone(
        'race',
        { fileType: 'TEXT', metrics: {} },
        'new',
      );
      expect((await repository.findById('race'))?.status).toBe('DONE');
    });

    it('processes streamed CSV and JSON Lines objects from S3', async () => {
      const { handler } = await import('../lambda/processor.js');
      const inputs = [
        {
          jobId: 'stream-csv',
          fileName: 'input.csv',
          content: 'amount\n0.1\n0.2\n',
          fileType: 'CSV',
          metrics: { sum: '0.3' },
        },
        {
          jobId: 'stream-jsonl',
          fileName: 'input.jsonl',
          content: '{"id":1,"name":"A"}\r\ninvalid\n',
          fileType: 'JSONL',
          metrics: { validRecords: 1, invalidRecords: 1 },
        },
      ];
      for (const input of inputs) {
        const Key = `${input.jobId}/${input.fileName}`;
        const job = {
          ...reserved(input.jobId, Math.floor(Date.now() / 1000) + 300),
          fileName: input.fileName,
          fileSizeBytes: Buffer.byteLength(input.content),
        };
        await repository.save(job);
        await s3.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key,
            Body: input.content,
          }),
        );
        objectKeys.push(Key);
        await handler({
          Records: [
            { s3: { bucket: { name: bucketName }, object: { key: Key } } },
          ],
        });
        const stored = await repository.findById(input.jobId);
        expect(stored?.status).toBe('DONE');
        expect(JSON.parse(stored?.resultJson ?? '{}') as unknown).toMatchObject(
          {
            fileType: input.fileType,
            metrics: input.metrics,
          },
        );
      }
    });
  },
);
