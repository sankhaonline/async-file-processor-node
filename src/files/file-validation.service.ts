import { BadRequestException, Injectable } from '@nestjs/common';
import type { Express } from 'express';

import { DIRECT_UPLOAD_MAX_FILE_SIZE_BYTES } from './upload-multipart';

const ALLOWED_EXTENSIONS = ['.csv', '.json', '.jsonl', '.txt'];
const ALLOWED_CONTENT_TYPES = new Set([
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/json',
  'application/jsonl',
  'application/x-ndjson',
  'application/jsonlines',
  'text/plain',
  'application/octet-stream',
]);

@Injectable()
export class FileValidationService {
  validate(
    file: Express.Multer.File | undefined,
  ): asserts file is Express.Multer.File {
    if (!file) {
      throw new BadRequestException('File is required');
    }
    if (file.size === 0) {
      throw new BadRequestException('File cannot be empty');
    }
    if (file.size > DIRECT_UPLOAD_MAX_FILE_SIZE_BYTES) {
      throw new BadRequestException(
        `File size exceeds maximum allowed size of ${DIRECT_UPLOAD_MAX_FILE_SIZE_BYTES} bytes`,
      );
    }
    this.validateNameAndType(file.originalname, file.mimetype);
    try {
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        file.buffer,
      );
    } catch (error) {
      throw new BadRequestException('File content must be valid UTF-8', {
        cause: error,
      });
    }
  }

  validateMetadata(
    fileName: string,
    fileSizeBytes: number,
    contentType: string | undefined,
    maximumFileSizeBytes: number,
    minimumFileSizeBytes: number,
  ): void {
    if (
      !Number.isSafeInteger(fileSizeBytes) ||
      fileSizeBytes <= minimumFileSizeBytes ||
      fileSizeBytes > maximumFileSizeBytes
    ) {
      throw new BadRequestException(
        `Multipart file size must be greater than ${minimumFileSizeBytes} and no more than ${maximumFileSizeBytes} bytes`,
      );
    }
    this.validateNameAndType(fileName, contentType);
  }

  private validateNameAndType(
    fileName: string,
    contentType: string | undefined,
  ): void {
    if (!fileName.trim()) {
      throw new BadRequestException('File name is missing');
    }
    if (fileName.includes('/') || fileName.includes('\\')) {
      throw new BadRequestException(
        'File name must not contain path separators',
      );
    }
    const normalizedName = fileName.toLowerCase();
    if (
      !ALLOWED_EXTENSIONS.some((extension) =>
        normalizedName.endsWith(extension),
      )
    ) {
      throw new BadRequestException(
        'Unsupported file type. Allowed types: .csv, .json, .jsonl, .txt',
      );
    }
    const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType && !ALLOWED_CONTENT_TYPES.has(mediaType)) {
      throw new BadRequestException(`Unsupported content type: ${contentType}`);
    }
  }
}
