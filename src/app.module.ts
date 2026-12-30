import { Module } from '@nestjs/common';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { AwsClientsModule } from './aws/aws-clients.module';
import { DYNAMODB_DOCUMENT_CLIENT } from './aws/tokens';
import { FilesController } from './files/files.controller';
import { JobsController } from './jobs/jobs.controller';
import { DynamoJobRepository } from './jobs/dynamo-job.repository';
import { FileValidationService } from './files/file-validation.service';
import { UploadService } from './files/upload.service';
import { MultipartUploadService } from './files/multipart-upload.service';
import { JobService } from './jobs/job.service';
import { HealthController } from './health/health.controller';
import { OidcGuard } from './auth/oidc.guard';

@Module({
  imports: [AwsClientsModule],
  controllers: [FilesController, JobsController, HealthController],
  providers: [
    {
      provide: DynamoJobRepository,
      inject: [DYNAMODB_DOCUMENT_CLIENT],
      useFactory: (dynamo: DynamoDBDocumentClient) =>
        new DynamoJobRepository(dynamo),
    },
    FileValidationService,
    UploadService,
    MultipartUploadService,
    JobService,
    OidcGuard,
  ],
})
export class AppModule {}
