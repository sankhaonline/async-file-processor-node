import {
  Controller,
  Headers,
  Post,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiHeader, ApiTags } from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { UploadService } from './upload.service';
import { UPLOAD_MULTIPART_LIMITS } from './upload-multipart';

@ApiTags('files')
@Controller('files')
export class FilesController {
  constructor(private readonly uploadService: UploadService) {}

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
    @Req() request: Request,
  ) {
    const correlationId = String(
      request.res?.locals.correlationId ?? randomUUID(),
    );
    return this.uploadService.upload(file, idempotencyKey, correlationId);
  }
}
