import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';
import { AwsClientsModule } from './aws-clients.module';
import { DYNAMODB_DOCUMENT_CLIENT, S3_CLIENT } from './tokens';

describe('AwsClientsModule', () => {
  it('exports the configured AWS client providers', () => {
    expect(
      Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AwsClientsModule),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provide: DYNAMODB_DOCUMENT_CLIENT }),
        expect.objectContaining({ provide: S3_CLIENT }),
      ]),
    );
    expect(
      Reflect.getMetadata(MODULE_METADATA.EXPORTS, AwsClientsModule),
    ).toEqual([DYNAMODB_DOCUMENT_CLIENT, S3_CLIENT]);
  });
});
