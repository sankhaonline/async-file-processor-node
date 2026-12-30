import {
  Body,
  Controller,
  Delete,
  Headers,
  Param,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiHeader,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { UploadService } from './upload.service';
import { UPLOAD_MULTIPART_LIMITS } from './upload-multipart';
import { MultipartUploadService } from './multipart-upload.service';
import type {
  MultipartCompleteRequest,
  MultipartInitiateRequest,
  MultipartSignPartsRequest,
} from './multipart-upload.types';
import {
  authenticatedOwner,
  OidcGuard,
  type AuthenticatedRequest,
} from '../auth/oidc.guard';

@ApiTags('files')
@ApiBearerAuth()
@Controller('files')
@UseGuards(OidcGuard)
export class FilesController {
  constructor(
    private readonly uploadService: UploadService,
    private readonly multipartUploadService?: MultipartUploadService,
  ) {}

  @Post()
  @ApiConsumes('multipart/form-data')
  @ApiHeader({
    name: 'X-Idempotency-Key',
    required: false,
    description: 'Optional key reused to deduplicate upload retries',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: UPLOAD_MULTIPART_LIMITS,
    }),
  )
  upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Req() request: AuthenticatedRequest,
  ) {
    const correlationId = String(
      request.res?.locals.correlationId ?? randomUUID(),
    );
    return this.uploadService.upload(
      file,
      idempotencyKey,
      correlationId,
      authenticatedOwner(request),
    );
  }

  @Post('multipart/initiate')
  @ApiResponse({
    status: 201,
    description:
      'Multipart upload session with fixed part size and total part count',
  })
  @ApiHeader({
    name: 'X-Idempotency-Key',
    required: false,
    description: 'Optional key reused to deduplicate multipart upload retries',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['fileName', 'fileSizeBytes'],
      properties: {
        fileName: { type: 'string', example: 'large-input.csv' },
        fileSizeBytes: {
          type: 'integer',
          format: 'int64',
          example: 104857600,
        },
        contentType: { type: 'string', example: 'text/csv' },
      },
    },
  })
  initiateMultipart(
    @Body() body: MultipartInitiateRequest,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.multipart().initiate(
      body,
      idempotencyKey,
      String(request.res?.locals.correlationId ?? randomUUID()),
      authenticatedOwner(request),
    );
  }

  @Post('multipart/:jobId/parts')
  @ApiResponse({ status: 201, description: 'Presigned S3 part PUT URLs' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['partNumbers'],
      properties: {
        partNumbers: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
        },
      },
    },
  })
  signMultipartParts(
    @Param('jobId') jobId: string,
    @Body() body: MultipartSignPartsRequest,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.multipart().signParts(
      jobId,
      body?.partNumbers,
      authenticatedOwner(request),
    );
  }

  @Post('multipart/:jobId/complete')
  @ApiResponse({ status: 201, description: 'Multipart upload completed' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['parts'],
      properties: {
        parts: {
          type: 'array',
          items: {
            type: 'object',
            required: ['partNumber', 'eTag'],
            properties: {
              partNumber: { type: 'integer', minimum: 1 },
              eTag: { type: 'string' },
            },
          },
        },
      },
    },
  })
  completeMultipart(
    @Param('jobId') jobId: string,
    @Body() body: MultipartCompleteRequest,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.multipart().complete(
      jobId,
      body?.parts,
      authenticatedOwner(request),
    );
  }

  @Delete('multipart/:jobId')
  @ApiResponse({ status: 200, description: 'Multipart upload aborted' })
  abortMultipart(
    @Param('jobId') jobId: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.multipart().abort(jobId, authenticatedOwner(request));
  }

  private multipart(): MultipartUploadService {
    if (!this.multipartUploadService) {
      throw new Error('Multipart upload service is not configured');
    }
    return this.multipartUploadService;
  }
}
