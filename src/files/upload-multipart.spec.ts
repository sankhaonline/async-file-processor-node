import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import multer, { memoryStorage } from 'multer';
import { UPLOAD_MULTIPART_LIMITS } from './upload-multipart';

describe('upload multipart limits', () => {
  const server = createServer((request, response) => {
    multer({
      storage: memoryStorage(),
      limits: UPLOAD_MULTIPART_LIMITS,
    }).single('file')(request, response, (error) => {
      response.statusCode = error ? 400 : 200;
      response.end();
    });
  });

  afterEach(async () => {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('rejects unexpected multipart fields', async () => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    const form = new FormData();
    form.append('file', new Blob(['content']), 'input.txt');
    form.append('extra', 'unexpected');

    const response = await fetch(`http://127.0.0.1:${address.port}`, {
      method: 'POST',
      body: form,
    });

    expect(response.status).toBe(400);
  });
});
