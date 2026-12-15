import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handler, type S3Event } from '../lambda/processor';
import { structuredLogger } from '../common/structured-logger';

const maxQueueSize = 100;
const maximumAttempts = Number(process.env.MAXIMUM_RETRIES ?? 2) + 1;
const queue: S3Event[] = [];
let processing = false;

const port = Number(process.env.LOCAL_PROCESSOR_PORT ?? 9001);
const server = createServer((request, response) => {
  void handleRequest(request, response);
});

server.listen(port, '0.0.0.0', () => {
  structuredLogger.log(`Local S3-event handler listening on port ${port}`);
  void processQueue();
});

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/events') {
    response.writeHead(404).end();
    return;
  }
  let body: Buffer;
  try {
    body = await readRequestBody(request);
  } catch (error) {
    structuredLogger.warn(
      `Rejected local event request: ${error instanceof Error ? error.message : String(error)}`,
    );
    response.writeHead(413).end();
    return;
  }

  try {
    const event = JSON.parse(body.toString('utf8')) as S3Event;
    const records = event.Records ?? event.records;
    if (!Array.isArray(records) || records.length === 0) {
      response.writeHead(400).end();
      return;
    }
    for (const record of records) {
      if (!record.s3?.bucket?.name || !record.s3.object?.key) {
        response.writeHead(400).end();
        return;
      }
    }
    if (queue.length >= maxQueueSize) {
      response.writeHead(503).end();
      return;
    }
    queue.push(event);
    response.writeHead(202).end();
    void processQueue();
  } catch (error) {
    structuredLogger.warn(
      `Unable to accept local S3 event: ${error instanceof Error ? error.message : String(error)}`,
    );
    response.writeHead(400).end();
  }
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) {
      throw new Error('Event payload exceeds one MiB');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function processQueue(): Promise<void> {
  if (processing) {
    return;
  }
  processing = true;
  try {
    while (queue.length > 0) {
      const event = queue.shift();
      if (!event) {
        continue;
      }
      for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
        try {
          await handler(event);
          break;
        } catch (error) {
          structuredLogger.error(
            `Local event processing attempt ${attempt}/${maximumAttempts} failed`,
            error instanceof Error ? error.stack : String(error),
          );
          if (attempt < maximumAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      }
    }
  } finally {
    processing = false;
  }
}
