import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  helmet: vi.fn().mockReturnValue('helmet-middleware'),
  createDocument: vi.fn().mockReturnValue({ openapi: '3.0.0' }),
  swaggerSetup: vi.fn(),
}));

vi.mock('@nestjs/core', () => ({
  NestFactory: { create: mocks.create },
}));

vi.mock('@nestjs/swagger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nestjs/swagger')>();
  return {
    ...actual,
    DocumentBuilder: class {
      setTitle() {
        return this;
      }
      setVersion() {
        return this;
      }
      addBearerAuth() {
        return this;
      }
      build() {
        return { title: 'Async File Processor API', version: '1.0' };
      }
    },
    SwaggerModule: {
      ...actual.SwaggerModule,
      createDocument: mocks.createDocument,
      setup: mocks.swaggerSetup,
    },
  };
});

vi.mock('helmet', () => ({ default: mocks.helmet }));

function application() {
  return {
    use: vi.fn(),
    enableCors: vi.fn(),
    useGlobalFilters: vi.fn(),
    listen: vi.fn().mockResolvedValue(undefined),
  };
}

describe('API bootstrap', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
    mocks.create.mockReset();
    mocks.helmet.mockClear();
    mocks.createDocument.mockClear();
    mocks.swaggerSetup.mockClear();
  });

  it('configures production security and listens on the configured port', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PORT', '8081');
    vi.stubEnv('APP_CORS_ALLOWED_ORIGIN', 'https://ui.example.test');
    const app = application();
    mocks.create.mockResolvedValue(app);

    await import('./main');
    await vi.waitFor(() => expect(app.listen).toHaveBeenCalled());

    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.helmet).toHaveBeenCalledWith(
      expect.objectContaining({
        contentSecurityPolicy: false,
        strictTransportSecurity: false,
        xFrameOptions: { action: 'deny' },
      }),
    );
    expect(app.enableCors).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: 'https://ui.example.test',
        maxAge: 3600,
      }),
    );
    expect(app.listen).toHaveBeenCalledWith(8081, '0.0.0.0');
    expect(mocks.swaggerSetup).not.toHaveBeenCalled();

    const securityMiddleware = app.use.mock.calls[1]?.[0] as (
      request: unknown,
      response: { setHeader: (name: string, value: string) => void },
      next: () => void,
    ) => void;
    const setHeader = vi.fn();
    const next = vi.fn();
    securityMiddleware({}, { setHeader }, next);
    expect(setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'none'",
    );
    expect(setHeader).toHaveBeenCalledWith(
      'Strict-Transport-Security',
      'max-age=31536000',
    );
    expect(next).toHaveBeenCalledOnce();
  }, 15_000);

  it('sets up Swagger and omits the HSTS header outside production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const app = application();
    mocks.create.mockResolvedValue(app);

    await import('./main');
    await vi.waitFor(() => expect(app.listen).toHaveBeenCalled());

    expect(mocks.createDocument).toHaveBeenCalledOnce();
    expect(mocks.swaggerSetup).toHaveBeenCalledWith('swagger-ui.html', app, {
      openapi: '3.0.0',
    });
    expect(app.listen).toHaveBeenCalledWith(8080, '0.0.0.0');

    const securityMiddleware = app.use.mock.calls[1]?.[0] as (
      request: unknown,
      response: { setHeader: (name: string, value: string) => void },
      next: () => void,
    ) => void;
    const setHeader = vi.fn();
    securityMiddleware({}, { setHeader }, vi.fn());
    expect(setHeader).toHaveBeenCalledTimes(1);
    expect(setHeader).toHaveBeenCalledWith(
      'Content-Security-Policy',
      "frame-ancestors 'none'",
    );
  }, 15_000);
});
