import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '../../src/cache/memoryCache.js';
import { assertClaimMatches } from '../../src/claims.js';
import { createAuthPlugin } from '../../src/fastify/authPlugin.js';
import { generateTestKeyPair, signTestToken } from '../fixtures/keys.js';

const JWKS_URL = 'https://iam.test.example.com/.well-known/jwks.json';
const AUDIENCE = 'test-service';

describe('createAuthPlugin (Fastify)', () => {
  let app: FastifyInstance;
  let cache: InMemoryCache;
  let keyPair: Awaited<ReturnType<typeof generateTestKeyPair>>;
  let cacheGetShouldThrow: boolean;

  beforeEach(async () => {
    cache = new InMemoryCache();
    keyPair = await generateTestKeyPair('kid-a');
    cacheGetShouldThrow = false;

    const realGet = cache.get.bind(cache);
    cache.get = async (key: string) => {
      if (cacheGetShouldThrow) throw new Error('cache backend unreachable');
      return realGet(key);
    };

    app = Fastify();

    const { requireAuth } = createAuthPlugin({
      app,
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async (url: string) => {
        if (url !== JWKS_URL) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify({ keys: [keyPair.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    app.post('/protected', { preHandler: requireAuth }, async (request) => {
      const body = request.body as { webhook_url?: string };
      assertClaimMatches(request.identity, 'webhook_url', body.webhook_url);
      return { sub: request.identity?.sub };
    });
    await app.ready();
  });

  it('rejects a request with no Authorization header (401)', async () => {
    const res = await app.inject({ method: 'POST', url: '/protected', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a malformed Authorization header (401)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: 'Token abc' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('accepts a valid token and populates request.identity', async () => {
    const token = await signTestToken(keyPair, { audience: AUDIENCE, claims: { sub: 'client-1' } });
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sub: 'client-1' });
  });

  it('rejects an invalid token (401), not a 500', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: 'Bearer not-a-real-jwt' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('propagates a non-AuthError failure (e.g. cache backend down) as a 500, not a false 401', async () => {
    cacheGetShouldThrow = true;
    const token = await signTestToken(keyPair, { audience: AUDIENCE, claims: { sub: 'client-1' } });
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(res.statusCode).toBe(500);
  });

  it('rejects when the body webhook_url does not match the caller identity claim (403)', async () => {
    const token = await signTestToken(keyPair, {
      audience: AUDIENCE,
      claims: { sub: 'client-1', webhook_url: 'https://caller.example.com/hook' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
      payload: { webhook_url: 'https://someone-else.example.com/hook' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('accepts when the body webhook_url matches the caller identity claim', async () => {
    const token = await signTestToken(keyPair, {
      audience: AUDIENCE,
      claims: { sub: 'client-1', webhook_url: 'https://caller.example.com/hook' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/protected',
      headers: { authorization: `Bearer ${token}` },
      payload: { webhook_url: 'https://caller.example.com/hook' },
    });
    expect(res.statusCode).toBe(200);
  });
});
