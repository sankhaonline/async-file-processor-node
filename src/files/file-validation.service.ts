import { BadRequestException, Injectable } from '@nestjs/common';
import type { Express } from 'express';

const MAX_FILE_SIZE_BYTES = 9 * 1024 * 1024;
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
    if (file.size > MAX_FILE_SIZE_BYTES) {
      throw new BadRequestException(
        `File size exceeds maximum allowed size of ${MAX_FILE_SIZE_BYTES} bytes`,
      );
    }
    if (!file.originalname.trim()) {
      throw new BadRequestException('File name is missing');
    }
    if (file.originalname.includes('/') || file.originalname.includes('\\')) {
      throw new BadRequestException(
        'File name must not contain path separators',
      );
    }
    const fileName = file.originalname.toLowerCase();
    if (!ALLOWED_EXTENSIONS.some((extension) => fileName.endsWith(extension))) {
      throw new BadRequestException(
        'Unsupported file type. Allowed types: .csv, .json, .jsonl, .txt',
      );
    }
    const mediaType =
      file.mimetype.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType && !ALLOWED_CONTENT_TYPES.has(mediaType)) {
      throw new BadRequestException(
        `Unsupported content type: ${file.mimetype}`,
      );
    }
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
}
