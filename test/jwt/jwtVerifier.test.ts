import { generateKeyPair, SignJWT } from 'jose';
import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '../../src/cache/memoryCache.js';
import { AuthError, JwksUnavailableError } from '../../src/errors.js';
import { createJwtVerifier } from '../../src/jwt/jwtVerifier.js';
import { generateTestKeyPair, signTestToken } from '../fixtures/keys.js';

const JWKS_URL = 'https://iam.test.example.com/.well-known/jwks.json';
const AUDIENCE = 'test-service';

describe('createJwtVerifier', () => {
  let cache: InMemoryCache;
  let fetchCount: number;
  let keyPairA: Awaited<ReturnType<typeof generateTestKeyPair>>;
  let keyPairB: Awaited<ReturnType<typeof generateTestKeyPair>>;

  beforeEach(async () => {
    cache = new InMemoryCache();
    fetchCount = 0;
    keyPairA = await generateTestKeyPair('kid-a');
    keyPairB = await generateTestKeyPair('kid-b');
  });

  function makeVerifier(overrides: { clockToleranceSeconds?: number; jwksCacheTtlSeconds?: number } = {}) {
    return createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: overrides.jwksCacheTtlSeconds ?? 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: overrides.clockToleranceSeconds ?? 0,
      },
      cache,
      fetchImpl: async (url: string) => {
        fetchCount += 1;
        if (url !== JWKS_URL) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify({ keys: [keyPairA.jwk, keyPairB.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
  }

  it('verifies a validly-signed token and returns its claims', async () => {
    const { verify } = makeVerifier();
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'some-client' } });
    const claims = await verify(token);
    expect(claims.sub).toBe('some-client');
    expect(claims.aud).toBe(AUDIENCE);
  });

  it('a second verification of the same token hits the token-hash cache, no new JWKS fetch', async () => {
    const { verify } = makeVerifier();
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'cache-test' } });
    await verify(token);
    const afterFirst = fetchCount;
    await verify(token);
    expect(fetchCount).toBe(afterFirst);
  });

  it('two distinct tokens sharing a kid both verify correctly via the same cached JWKS document', async () => {
    const { verify } = makeVerifier();
    const tokenA = await signTestToken(keyPairB, { audience: AUDIENCE, claims: { sub: 'a' } });
    const tokenB = await signTestToken(keyPairB, { audience: AUDIENCE, claims: { sub: 'b' } });
    expect((await verify(tokenA)).sub).toBe('a');
    expect((await verify(tokenB)).sub).toBe('b');
    expect(fetchCount).toBe(1);
  });

  it('rejects a token signed for the wrong audience', async () => {
    const { verify } = makeVerifier();
    const token = await signTestToken(keyPairA, { audience: 'some-other-service', claims: { sub: 'x' } });
    await expect(verify(token)).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects a token with an unknown kid', async () => {
    const { verify } = makeVerifier();
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, kid: 'unknown-kid-not-in-jwks' });
    await expect(verify(token)).rejects.toBeInstanceOf(AuthError);
    await expect(verify(token)).rejects.toThrow(/unknown kid/);
  });

  it('rejects a malformed token', async () => {
    const { verify } = makeVerifier();
    await expect(verify('not-a-real-jwt')).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects an expired token', async () => {
    const { verify } = makeVerifier();
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, expiresIn: '-1s' });
    await expect(verify(token)).rejects.toBeInstanceOf(AuthError);
  });

  it('rejects a token signed with a key that does not match its claimed kid', async () => {
    const { verify } = makeVerifier();
    const { privateKey: otherPrivateKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ sub: 'x' })
      .setProtectedHeader({ alg: 'RS256', kid: keyPairA.kid })
      .setIssuedAt()
      .setAudience(AUDIENCE)
      .setExpirationTime('5m')
      .sign(otherPrivateKey);
    await expect(verify(token)).rejects.toBeInstanceOf(AuthError);
  });

  it('JWKS cache-miss under concurrent verifies for a fresh kid triggers exactly one fetch', async () => {
    const { verify } = makeVerifier();
    const tokens = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: `c${i}` } })
      )
    );
    await Promise.all(tokens.map((t) => verify(t)));
    expect(fetchCount).toBe(1);
  });

  it('rejects a token expired by 2s when clockToleranceSeconds is 0 (default)', async () => {
    const { verify } = makeVerifier({ clockToleranceSeconds: 0 });
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, expiresIn: '-2s' });
    await expect(verify(token)).rejects.toBeInstanceOf(AuthError);
  });

  it('accepts a token expired by 2s when clockToleranceSeconds is raised to 5', async () => {
    const { verify } = makeVerifier({ clockToleranceSeconds: 5 });
    const token = await signTestToken(keyPairA, { audience: AUDIENCE, expiresIn: '-2s' });
    const claims = await verify(token);
    expect(claims.aud).toBe(AUDIENCE);
  });

  it('two verifiers with different serviceName sharing one cache do not accept each others cached verdicts', async () => {
    const otherAudience = 'other-service';
    const { verify: verifyA } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () =>
        new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const { verify: verifyB } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: otherAudience,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () =>
        new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const token = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'client-1' } });
    const claims = await verifyA(token);
    expect(claims.aud).toBe(AUDIENCE);

    await expect(verifyB(token)).rejects.toBeInstanceOf(AuthError);
  });

  it('JWKS cache-miss under concurrent verifies for DIFFERENT fresh kids still triggers only one fetch (shared document, single-flighted)', async () => {
    const { verify } = makeVerifier();
    const tokenA = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'a' } });
    const tokenB = await signTestToken(keyPairB, { audience: AUDIENCE, claims: { sub: 'b' } });
    await Promise.all([verify(tokenA), verify(tokenB)]);
    expect(fetchCount).toBe(1);
  });

  it('a second request for a still-unknown kid does not re-trigger a JWKS fetch (the whole document is cached, not just known kids)', async () => {
    const { verify } = makeVerifier();
    const token1 = await signTestToken(keyPairA, { audience: AUDIENCE, kid: 'totally-unknown-kid' });
    await expect(verify(token1)).rejects.toBeInstanceOf(AuthError);
    const afterFirst = fetchCount;

    const token2 = await signTestToken(keyPairA, { audience: AUDIENCE, kid: 'totally-unknown-kid' });
    await expect(verify(token2)).rejects.toBeInstanceOf(AuthError);
    expect(fetchCount).toBe(afterFirst);
  });

  it('a kid added to the IAM after the JWKS document was cached is rejected until the cache naturally expires (documented tradeoff, not a bug)', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const token = await signTestToken(keyPairB, { audience: AUDIENCE, claims: { sub: 'rotated-in' } });

    const warmingToken = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'warm' } });
    await verify(warmingToken);
    const afterWarm = fetchCount;

    await expect(verify(token)).rejects.toThrow(/unknown kid/);
    // No retry against a fresh fetch -- the cached document is authoritative until its own TTL
    // lapses, by design.
    expect(fetchCount).toBe(afterWarm);
  });

  it('throws a clear JwksUnavailableError (not a raw parse/property error) when the JWKS response is missing a keys array', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache: new InMemoryCache(),
      fetchImpl: async () =>
        new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const token = await signTestToken(keyPairA, { audience: AUDIENCE });

    let caught: unknown;
    try {
      await verify(token);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(JwksUnavailableError);
    expect((caught as Error).message).toMatch(/keys array/);
  });

  it('throws a JwksUnavailableError (not an AuthError, so it surfaces as a 500, not a 401) when the JWKS endpoint returns a non-2xx status', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache: new InMemoryCache(),
      fetchImpl: async () => new Response('service unavailable', { status: 503 }),
    });
    const token = await signTestToken(keyPairA, { audience: AUDIENCE });

    await expect(verify(token)).rejects.toBeInstanceOf(JwksUnavailableError);
    await expect(verify(token)).rejects.not.toBeInstanceOf(AuthError);
  });

  it('a concurrent verify for a DIFFERENT genuinely-unknown kid resolves promptly (single fetch, single-flighted over the shared document)', async () => {
    const { verify } = makeVerifier();
    const tokenUnknownKidOne = await signTestToken(keyPairA, {
      audience: AUDIENCE,
      kid: 'unknown-kid-one',
    });
    const tokenUnknownKidTwo = await signTestToken(keyPairA, {
      audience: AUDIENCE,
      kid: 'unknown-kid-two',
    });

    const start = Date.now();
    const results = await Promise.allSettled([verify(tokenUnknownKidOne), verify(tokenUnknownKidTwo)]);
    const elapsedMs = Date.now() - start;

    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(fetchCount).toBe(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it('uses Cache-Control: max-age from the JWKS response as the cache TTL, refetching once it lapses', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=1' },
        });
      },
    });

    const tokenBeforeExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'first' } });
    await verify(tokenBeforeExpiry);
    expect(fetchCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const tokenAfterExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'second' } });
    await verify(tokenAfterExpiry);
    expect(fetchCount).toBe(2);
  });

  it('falls back to jwksCacheTtlSeconds when the JWKS response has no Cache-Control header', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 1,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const tokenBeforeExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'first' } });
    await verify(tokenBeforeExpiry);
    expect(fetchCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const tokenAfterExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'second' } });
    await verify(tokenAfterExpiry);
    expect(fetchCount).toBe(2);
  });

  it('falls back to jwksCacheTtlSeconds when Cache-Control max-age has trailing garbage (not silently truncated)', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 1,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response(JSON.stringify({ keys: [keyPairA.jwk] }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800abc' },
        });
      },
    });

    const tokenBeforeExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'first' } });
    await verify(tokenBeforeExpiry);
    expect(fetchCount).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const tokenAfterExpiry = await signTestToken(keyPairA, { audience: AUDIENCE, claims: { sub: 'second' } });
    await verify(tokenAfterExpiry);
    expect(fetchCount).toBe(2);
  });

  it('throws a clear JwksUnavailableError (not a raw SyntaxError) when the JWKS response body is not valid JSON', async () => {
    const { verify } = createJwtVerifier({
      config: {
        jwksUrl: JWKS_URL,
        serviceName: AUDIENCE,
        jwksCacheTtlSeconds: 604_800,
        tokenCacheMaxTtlSeconds: 300,
        clockToleranceSeconds: 0,
      },
      cache: new InMemoryCache(),
      fetchImpl: async () =>
        new Response('not-json{{', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const token = await signTestToken(keyPairA, { audience: AUDIENCE });

    await expect(verify(token)).rejects.toBeInstanceOf(JwksUnavailableError);
    await expect(verify(token)).rejects.toThrow(/keys array/);
  });
});
