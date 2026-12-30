import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

const state = vi.hoisted(() => ({
  createServer: vi.fn(),
  requestHandler: null as
    ((req: IncomingMessage, res: ServerResponse) => void) | null,
  processor: vi.fn(),
}));

vi.mock('node:http', () => ({ createServer: state.createServer }));
vi.mock('../lambda/processor', () => ({ handler: state.processor }));

async function loadWorker(maximumRetries = '0') {
  vi.resetModules();
  vi.stubEnv('MAXIMUM_RETRIES', maximumRetries);
  vi.stubEnv('LOCAL_PROCESSOR_PORT', '9002');
  state.requestHandler = undefined;
  state.processor.mockReset().mockResolvedValue(undefined);
  const server = {
    listen: vi.fn((_port: number, _host: string, callback: () => void) => {
      callback();
      return server;
    }),
  };
  state.createServer
    .mockReset()
    .mockImplementation(
      (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
        state.requestHandler = handler;
        return server;
      },
    );

  await import('./worker');
  expect(state.requestHandler).toBeTypeOf('function');
}

async function request(
  method: string,
  url: string,
  body = '',
): Promise<number> {
  const callback = state.requestHandler;
  if (!callback) {
    throw new Error('Local worker request handler was not registered');
  }
  const input = Readable.from(
    body.length > 0 ? [Buffer.from(body, 'utf8')] : [],
  ) as IncomingMessage;
  Object.assign(input, { method, url });
  let resolve!: (status: number) => void;
  const completed = new Promise<number>((done) => {
    resolve = done;
  });
  let status = 0;
  const response = {
    writeHead: vi.fn((value: number) => {
      status = value;
      return response;
    }),
    end: vi.fn(() => resolve(status)),
  } as unknown as ServerResponse;

  callback(input, response);
  return completed;
}

function validEvent() {
  return JSON.stringify({
    Records: [
      {
        s3: {
          bucket: { name: 'uploads' },
          object: { key: 'job-1%2Ffile.txt' },
        },
      },
    ],
  });
}

beforeEach(async () => {
  await loadWorker();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('local S3-event worker', () => {
  it('rejects unknown routes and non-POST requests', async () => {
    await expect(request('GET', '/events')).resolves.toBe(404);
    await expect(request('POST', '/other', validEvent())).resolves.toBe(404);
  });

  it('rejects oversized, malformed, empty, and incomplete event requests', async () => {
    await expect(
      request('POST', '/events', 'x'.repeat(1024 * 1024 + 1)),
    ).resolves.toBe(413);
    await expect(request('POST', '/events', '{bad')).resolves.toBe(400);
    await expect(
      request('POST', '/events', JSON.stringify({ Records: [] })),
    ).resolves.toBe(400);
    await expect(
      request(
        'POST',
        '/events',
        JSON.stringify({ Records: [{ s3: { bucket: { name: 'uploads' } } }] }),
      ),
    ).resolves.toBe(400);
  });

  it('queues valid events and invokes the processor', async () => {
    await expect(request('POST', '/events', validEvent())).resolves.toBe(202);

    await vi.waitFor(() => {
      expect(state.processor).toHaveBeenCalledWith(JSON.parse(validEvent()));
    });
  });

  it('returns service unavailable when the bounded queue is full', async () => {
    let release!: () => void;
    const processing = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.processor.mockReturnValue(processing);
    await expect(request('POST', '/events', validEvent())).resolves.toBe(202);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));

    for (let index = 0; index < 100; index++) {
      expect(await request('POST', '/events', validEvent())).toBe(202);
    }
    await expect(request('POST', '/events', validEvent())).resolves.toBe(503);

    release();
    await vi.waitFor(() => {
      expect(state.processor).toHaveBeenCalledTimes(101);
    });
  });

  it('retries a failed event and continues after the retry succeeds', async () => {
    await loadWorker('1');
    state.processor
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce(undefined);

    await expect(request('POST', '/events', validEvent())).resolves.toBe(202);

    await vi.waitFor(() => expect(state.processor).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
  });
});
