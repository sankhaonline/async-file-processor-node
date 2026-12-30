import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request } from 'express';

export interface AuthenticatedRequest extends Request {
  ownerId?: string;
}

interface AuthConfiguration {
  issuer: string;
  audience?: string;
  cognitoClientId?: string;
  requiredScope?: string;
}

function configuration(): AuthConfiguration {
  const isProduction = process.env.NODE_ENV === 'production';
  const issuer =
    process.env.APP_AUTH_ISSUER?.trim() ||
    (isProduction ? '' : 'http://localhost:8081/realms/fileprocessor');
  if (!issuer) throw new Error('APP_AUTH_ISSUER is required');
  const url = new URL(issuer);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && !isProduction && url.hostname === 'localhost')
  ) {
    throw new Error('APP_AUTH_ISSUER must use HTTPS outside local development');
  }
  if (issuer.endsWith('/')) {
    throw new Error('APP_AUTH_ISSUER must not end with a slash');
  }

  const provider = process.env.APP_AUTH_PROVIDER?.trim() || 'oidc';
  if (provider === 'cognito') {
    const cognitoClientId = process.env.APP_AUTH_CLIENT_ID?.trim();
    const requiredScope = process.env.APP_AUTH_REQUIRED_SCOPE?.trim();
    if (!cognitoClientId || !requiredScope) {
      throw new Error(
        'APP_AUTH_CLIENT_ID and APP_AUTH_REQUIRED_SCOPE are required for Cognito',
      );
    }
    return { issuer, cognitoClientId, requiredScope };
  }
  if (provider !== 'oidc') throw new Error('Unsupported APP_AUTH_PROVIDER');
  const audience =
    process.env.APP_AUTH_AUDIENCE?.trim() ||
    (isProduction ? '' : 'fileprocessor-api');
  if (!audience) throw new Error('APP_AUTH_AUDIENCE is required');
  return { issuer, audience };
}

@Injectable()
export class OidcGuard implements CanActivate {
  private readonly logger = new Logger(OidcGuard.name);
  private verifier?: Promise<{
    config: AuthConfiguration;
    verify: (token: string) => Promise<string>;
  }>;

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authorization = request.headers.authorization;
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match?.[1]) throw new UnauthorizedException('Bearer token required');

    try {
      this.verifier ??= this.createVerifier();
      const { verify } = await this.verifier;
      request.ownerId = await verify(match[1]);
      return true;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      this.logger.error(
        'Token verification is unavailable',
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException('Authentication is unavailable');
    }
  }

  private async createVerifier(): Promise<{
    config: AuthConfiguration;
    verify: (token: string) => Promise<string>;
  }> {
    const config = configuration();
    const jose = await import('jose');
    const keySet = jose.createRemoteJWKSet(
      new URL(`${config.issuer}/protocol/openid-connect/certs`),
    );
    const cognitoKeys = config.cognitoClientId
      ? jose.createRemoteJWKSet(
          new URL(`${config.issuer}/.well-known/jwks.json`),
        )
      : keySet;

    return {
      config,
      verify: async (token: string) => {
        try {
          const { payload } = await jose.jwtVerify(token, cognitoKeys, {
            issuer: config.issuer,
            ...(config.audience ? { audience: config.audience } : {}),
            algorithms: ['RS256'],
            requiredClaims: ['iss', 'sub', 'exp'],
          });
          if (!payload.sub) throw new UnauthorizedException('Invalid token');
          if (config.cognitoClientId) {
            const scopes =
              typeof payload.scope === 'string' ? payload.scope.split(' ') : [];
            if (
              payload.token_use !== 'access' ||
              payload.client_id !== config.cognitoClientId ||
              !config.requiredScope ||
              !scopes.includes(config.requiredScope)
            ) {
              throw new UnauthorizedException('Invalid token');
            }
          }
          return createHash('sha256')
            .update(JSON.stringify([config.issuer, payload.sub]))
            .digest('hex');
        } catch (error) {
          if (error instanceof UnauthorizedException) throw error;
          if (
            error instanceof jose.errors.JOSEError &&
            error.code !== 'ERR_JWKS_TIMEOUT'
          ) {
            throw new UnauthorizedException('Invalid token');
          }
          throw error;
        }
      },
    };
  }
}

export function authenticatedOwner(request: AuthenticatedRequest): string {
  if (!request.ownerId)
    throw new UnauthorizedException('Authentication required');
  return request.ownerId;
}
