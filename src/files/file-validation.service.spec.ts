import { describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { Readable } from 'node:stream';
import { FileValidationService } from './file-validation.service';

function makeFile(
  overrides: Partial<Express.Multer.File> = {},
): Express.Multer.File {
  const buffer = Buffer.from('sample', 'utf8');
  return {
    fieldname: 'file',
    originalname: 'sample.txt',
    encoding: '7bit',
    mimetype: 'text/plain',
    size: buffer.length,
    destination: '',
    filename: 'sample.txt',
    path: '',
    buffer,
    stream: Readable.from([]),
    ...overrides,
  };
}

describe('FileValidationService', () => {
  const validator = new FileValidationService();

  it('accepts a supported non-empty UTF-8 upload', () => {
    expect(() => validator.validate(makeFile())).not.toThrow();
  });

  it.each([
    [makeFile({ originalname: 'sample.exe' }), 'Unsupported file type'],
    [makeFile({ originalname: '..\\sample.txt' }), 'path separators'],
    [makeFile({ mimetype: 'image/png' }), 'Unsupported content type'],
    [makeFile({ buffer: Buffer.from([0xff, 0xfe]) }), 'valid UTF-8'],
    [makeFile({ size: 0, buffer: Buffer.alloc(0) }), 'cannot be empty'],
  ])('rejects invalid metadata or content', (file, message) => {
    expect(() => validator.validate(file)).toThrow(message);
  });

  it('rejects uploads larger than 9 MiB', () => {
    expect(() =>
      validator.validate(makeFile({ size: 9 * 1024 * 1024 + 1 })),
    ).toThrow('File size exceeds maximum allowed size');
  });
});
