import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ExecutionContext } from '@nestjs/common';
import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { OidcGuard, type AuthenticatedRequest } from './oidc.guard';

let server: Server;
let issuer: string;
let privateKey: CryptoKey;

beforeAll(async () => {
  const jose = await import('jose');
  const keys = await jose.generateKeyPair('RS256', { extractable: true });
  privateKey = keys.privateKey;
  const publicKey = await jose.exportJWK(keys.publicKey);
  publicKey.kid = 'test-key';
  publicKey.alg = 'RS256';
  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [publicKey] }));
  });
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  issuer = `http://localhost:${(server.address() as AddressInfo).port}/issuer`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function context(authorization?: string): {
  request: AuthenticatedRequest;
  execution: ExecutionContext;
} {
  const request = { headers: { authorization } } as AuthenticatedRequest;
  return {
    request,
    execution: {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext,
  };
}

async function token(
  audience: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const { SignJWT } = await import('jose');
  return new SignJWT(extra)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setSubject('subject-1')
    .setAudience(audience)
    .setExpirationTime('5m')
    .sign(privateKey);
}

describe('OidcGuard', () => {
  it('accepts a signed access token for the configured issuer and audience', async () => {
    vi.stubEnv('APP_AUTH_ISSUER', issuer);
    vi.stubEnv('APP_AUTH_AUDIENCE', 'fileprocessor-api');
    const request = context(`Bearer ${await token('fileprocessor-api')}`);

    await expect(new OidcGuard().canActivate(request.execution)).resolves.toBe(
      true,
    );
    expect(request.request.ownerId).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects missing tokens and tokens for another audience', async () => {
    vi.stubEnv('APP_AUTH_ISSUER', issuer);
    vi.stubEnv('APP_AUTH_AUDIENCE', 'fileprocessor-api');
    await expect(
      new OidcGuard().canActivate(context().execution),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    const wrongAudience = context(`Bearer ${await token('other-api')}`);
    await expect(
      new OidcGuard().canActivate(wrongAudience.execution),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('requires Cognito access-token usage, app client and scope', async () => {
    vi.stubEnv('APP_AUTH_ISSUER', issuer);
    vi.stubEnv('APP_AUTH_PROVIDER', 'cognito');
    vi.stubEnv('APP_AUTH_CLIENT_ID', 'client-1');
    vi.stubEnv('APP_AUTH_REQUIRED_SCOPE', 'files/read');
    const claims = {
      token_use: 'access',
      client_id: 'client-1',
      scope: 'openid files/read',
    };
    const valid = context(`Bearer ${await token('ignored', claims)}`);
    await expect(new OidcGuard().canActivate(valid.execution)).resolves.toBe(
      true,
    );
    const idToken = context(
      `Bearer ${await token('ignored', { ...claims, token_use: 'id' })}`,
    );
    await expect(
      new OidcGuard().canActivate(idToken.execution),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    for (const invalid of [
      { ...claims, client_id: 'other-client' },
      { ...claims, scope: 'openid' },
    ]) {
      const request = context(`Bearer ${await token('ignored', invalid)}`);
      await expect(
        new OidcGuard().canActivate(request.execution),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('rejects expired tokens and tokens issued by a different issuer', async () => {
    vi.stubEnv('APP_AUTH_ISSUER', issuer);
    vi.stubEnv('APP_AUTH_AUDIENCE', 'fileprocessor-api');
    const { SignJWT } = await import('jose');
    for (const [tokenIssuer, expiry] of [
      [issuer, '1s ago'],
      [`${issuer}-other`, '5m'],
    ]) {
      const signed = await new SignJWT()
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(tokenIssuer)
        .setSubject('subject-1')
        .setAudience('fileprocessor-api')
        .setExpirationTime(expiry)
        .sign(privateKey);
      await expect(
        new OidcGuard().canActivate(context(`Bearer ${signed}`).execution),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('fails closed when the issuer is not configured in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('APP_AUTH_ISSUER', '');
    await expect(
      new OidcGuard().canActivate(context('Bearer example').execution),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
