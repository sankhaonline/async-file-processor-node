import { Module } from '@nestjs/common';
import { createDynamoDocumentClient, createS3Client } from './client-factory';
import { DYNAMODB_DOCUMENT_CLIENT, S3_CLIENT } from './tokens';

@Module({
  providers: [
    {
      provide: DYNAMODB_DOCUMENT_CLIENT,
      useFactory: createDynamoDocumentClient,
    },
    {
      provide: S3_CLIENT,
      useFactory: createS3Client,
    },
  ],
  exports: [DYNAMODB_DOCUMENT_CLIENT, S3_CLIENT],
})
export class AwsClientsModule {}
