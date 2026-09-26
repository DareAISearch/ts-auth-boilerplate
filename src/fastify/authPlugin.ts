import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { JWTPayload } from 'jose';
import type { Cache } from '../cache/types.js';
import type { AuthConfig } from '../config.js';
import { AuthError, HttpError, UnauthorizedError } from '../errors.js';
import { createJwtVerifier, type FetchImpl } from '../jwt/jwtVerifier.js';

declare module 'fastify' {
  interface FastifyRequest {
    identity?: JWTPayload;
  }
}

export interface AuthPluginDeps {
  app: FastifyInstance;
  config: Pick<
    AuthConfig,
    'jwksUrl' | 'serviceName' | 'jwksCacheTtlSeconds' | 'tokenCacheMaxTtlSeconds' | 'clockToleranceSeconds'
  >;
  cache: Cache;
  fetchImpl?: FetchImpl;
}

export interface AuthPlugin {
  requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  verify(token: string): Promise<JWTPayload>;
}

/**
 * Maps `HttpError` to `{error: code, message}`; never leaks other errors' messages. Called
 * automatically by `createAuthPlugin`.
 */
export function registerHttpErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof HttpError) {
      reply.code(err.statusCode).send({ error: err.code, message: err.message });
      return;
    }
    request.log.error(err);
    reply.code(500).send({ error: 'internal_server_error', message: 'Internal Server Error' });
  });
}

export function createAuthPlugin(deps: AuthPluginDeps): AuthPlugin {
  registerHttpErrorHandler(deps.app);
  const { verify } = createJwtVerifier(deps);

  async function requireAuth(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw new UnauthorizedError('missing bearer token');
    }

    const token = header.slice('Bearer '.length);
    try {
      request.identity = await verify(token);
    } catch (err) {
      // Only a verification failure becomes a 401 -- anything else (cache backend or JWKS
      // endpoint unreachable) propagates as-is so it surfaces as a 500 instead of masquerading as
      // a bad token.
      if (err instanceof AuthError) {
        // Logged server-side only -- returning it to the caller would let them fingerprint which
        // check failed.
        console.warn(`[ts-auth-boilerplate] token verification failed: ${err.message}`);
        throw new UnauthorizedError();
      }
      throw err;
    }
  }

  return { requireAuth, verify };
}
