import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import { AppModule } from './app.module';
import { AwsClientsModule } from './aws/aws-clients.module';
import { FilesController } from './files/files.controller';
import { HealthController } from './health/health.controller';
import { DynamoJobRepository } from './jobs/dynamo-job.repository';
import { JobsController } from './jobs/jobs.controller';

describe('AppModule', () => {
  it('registers the API controllers and AWS client module', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, AppModule)).toContain(
      AwsClientsModule,
    );
    expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AppModule)).toEqual(
      [FilesController, JobsController, HealthController],
    );
  });

  it('creates the Dynamo repository from the injected document client', () => {
    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      AppModule,
    ) as unknown[];
    const repositoryProvider = providers.find(
      (
        provider,
      ): provider is {
        provide: unknown;
        useFactory: (client: unknown) => unknown;
      } =>
        typeof provider === 'object' &&
        provider !== null &&
        'provide' in provider &&
        provider.provide === DynamoJobRepository,
    );

    expect(repositoryProvider).toBeDefined();
    expect(repositoryProvider?.useFactory({ send: vi.fn() })).toBeInstanceOf(
      DynamoJobRepository,
    );
  });
});
