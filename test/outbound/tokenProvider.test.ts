import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '../../src/cache/memoryCache.js';
import { AuthConfigError, UpstreamError } from '../../src/errors.js';
import type { HttpClientOptions } from '../../src/httpClient.js';
import { createTokenProvider } from '../../src/outbound/tokenProvider.js';

const CONFIG = {
  iamServiceUrl: 'https://iam.test.example.com',
  serviceName: 'test-service',
  clientId: 'test-client-id',
  clientSecret: 'test-secret',
  outboundTokenMaxTtlSeconds: 3600,
  outboundTokenSafetyMarginSeconds: 30,
};

interface CapturedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

describe('createTokenProvider', () => {
  let cache: InMemoryCache;
  let mintCallCount: number;
  let capturedRequests: CapturedRequest[];
  let nextResponse: () => Promise<Response>;

  beforeEach(() => {
    cache = new InMemoryCache();
    mintCallCount = 0;
    capturedRequests = [];
    nextResponse = async () =>
      new Response(
        JSON.stringify({
          access_token: `token-for-call-${mintCallCount}`,
          token_type: 'Bearer',
          expires_in: 3600,
          expires_at: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
  });

  function makeProvider() {
    return createTokenProvider({
      config: CONFIG,
      cache,
      fetchImpl: async (url: string, init: HttpClientOptions = {}) => {
        mintCallCount += 1;
        capturedRequests.push({
          url,
          headers: (init.headers as Record<string, string> | undefined) ?? {},
          body: typeof init.body === 'string' ? init.body : '',
        });
        return nextResponse();
      },
    });
  }

  it('mints a fresh token when nothing is cached', async () => {
    const { getToken } = makeProvider();
    const token = await getToken('llm-gateway-fresh');
    expect(token).toBe('token-for-call-1');
  });

  it('POSTs to <iamServiceUrl>/token with a Basic auth header', async () => {
    const { getToken } = makeProvider();
    await getToken('llm-gateway-headers-test');
    const req = capturedRequests.at(-1)!;
    expect(req.url).toBe('https://iam.test.example.com/token');
    const authHeader = req.headers.Authorization;
    expect(authHeader).toMatch(/^Basic /);
    const decoded = Buffer.from(authHeader!.replace('Basic ', ''), 'base64').toString('utf-8');
    expect(decoded).toBe('test-client-id:test-secret');
  });

  it('sends the requested aud in the request body', async () => {
    const { getToken } = makeProvider();
    await getToken('some-specific-audience');
    const req = capturedRequests.at(-1)!;
    expect(JSON.parse(req.body).aud).toBe('some-specific-audience');
  });

  it('sends config.serviceName as sub in the request body automatically, without the caller passing it', async () => {
    const { getToken } = makeProvider();
    await getToken('some-specific-audience');
    const req = capturedRequests.at(-1)!;
    expect(JSON.parse(req.body).sub).toBe('test-service');
  });

  it('sends customClaims nested under custom_claims in the mint request body when supplied', async () => {
    const { getToken } = makeProvider();
    await getToken('llm-gateway-with-hook', {
      webhook_url: 'https://service.example.com/v1/webhooks/llm-gateway',
    });
    const req = capturedRequests.at(-1)!;
    const parsed = JSON.parse(req.body);
    expect(parsed.custom_claims).toEqual({
      webhook_url: 'https://service.example.com/v1/webhooks/llm-gateway',
    });
  });

  it('omits custom_claims entirely from the mint request body when not supplied', async () => {
    const { getToken } = makeProvider();
    await getToken('some-caller-sub');
    const req = capturedRequests.at(-1)!;
    expect('custom_claims' in JSON.parse(req.body)).toBe(false);
  });

  it('a second call for the same aud is served from cache, no new mint', async () => {
    const { getToken } = makeProvider();
    const before = mintCallCount;
    const first = await getToken('cache-me');
    const afterFirst = mintCallCount;
    const second = await getToken('cache-me');
    expect(afterFirst).toBe(before + 1);
    expect(mintCallCount).toBe(afterFirst);
    expect(first).toBe(second);
  });

  it('different aud values get independent tokens', async () => {
    const { getToken } = makeProvider();
    const a = await getToken('aud-a');
    const b = await getToken('aud-b');
    expect(a).not.toBe(b);
  });

  it('different customClaims for the same aud get independent tokens, not a stale cache hit', async () => {
    const { getToken } = makeProvider();
    const before = mintCallCount;
    const withA = await getToken('shared-aud', { webhook_url: 'https://a.example.com/hook' });
    const withB = await getToken('shared-aud', { webhook_url: 'https://b.example.com/hook' });
    expect(withA).not.toBe(withB);
    expect(mintCallCount).toBe(before + 2);
  });

  it('the same customClaims content for the same aud shares a cache entry regardless of key order', async () => {
    const { getToken } = makeProvider();
    const before = mintCallCount;
    const first = await getToken('shared-aud-2', { a: '1', b: '2' });
    const second = await getToken('shared-aud-2', { b: '2', a: '1' });
    expect(first).toBe(second);
    expect(mintCallCount).toBe(before + 1);
  });

  it('customClaims omitted vs. an explicit empty object are cached independently', async () => {
    const { getToken } = makeProvider();
    const before = mintCallCount;
    await getToken('shared-aud-3');
    await getToken('shared-aud-3', {});
    expect(mintCallCount).toBe(before + 2);
  });

  it('concurrent getToken calls for a fresh aud trigger exactly one mint (stampede protection)', async () => {
    const { getToken } = makeProvider();
    const results = await Promise.all(Array.from({ length: 8 }, () => getToken('concurrent-aud')));
    expect(new Set(results).size).toBe(1);
    expect(mintCallCount).toBe(1);
  });

  it('throws an UpstreamError when the IAM service responds with a non-2xx status', async () => {
    nextResponse = async () => new Response('unauthorized', { status: 401 });
    const { getToken } = makeProvider();
    await expect(getToken('will-fail')).rejects.toBeInstanceOf(UpstreamError);
    await expect(getToken('will-fail')).rejects.toThrow(/IAM token mint failed/);
  });

  it("caches for iam-service's actual expires_in, not our own requested max TTL, when iam-service grants less", async () => {
    nextResponse = async () =>
      new Response(
        JSON.stringify({
          access_token: 'short-lived-token',
          token_type: 'Bearer',
          expires_in: 5,
          expires_at: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const { getToken } = makeProvider();
    const before = mintCallCount;
    const token = await getToken('short-ttl-aud');
    expect(token).toBe('short-lived-token');
    // safety margin (30s) exceeds expires_in (5s), so ttl <= 0 and it must not be cached at all.
    await getToken('short-ttl-aud');
    expect(mintCallCount).toBe(before + 2);
  });

  it('throws a clear error, instead of returning it, when the IAM response has a missing/null access_token', async () => {
    nextResponse = async () =>
      new Response(
        JSON.stringify({ access_token: null, token_type: 'Bearer', expires_in: 3600, expires_at: 0 }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      );
    const { getToken } = makeProvider();
    await expect(getToken('malformed-token-aud')).rejects.toBeInstanceOf(UpstreamError);
    await expect(getToken('malformed-token-aud')).rejects.toThrow(/malformed response.*access_token/);
  });

  it('throws a clear error, instead of silently skipping caching, when the IAM response has a non-numeric expires_in', async () => {
    nextResponse = async () =>
      new Response(
        JSON.stringify({
          access_token: 'a-real-token',
          token_type: 'Bearer',
          expires_in: 'soon',
          expires_at: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const { getToken } = makeProvider();
    await expect(getToken('bad-expires-aud')).rejects.toBeInstanceOf(UpstreamError);
    await expect(getToken('bad-expires-aud')).rejects.toThrow(/malformed response.*expires_in/);
  });

  it('throws a clear UpstreamError, not a raw SyntaxError, when the IAM response body is not valid JSON', async () => {
    nextResponse = async () =>
      new Response('not-json{{', { status: 200, headers: { 'content-type': 'application/json' } });
    const { getToken } = makeProvider();
    await expect(getToken('invalid-json-aud')).rejects.toBeInstanceOf(UpstreamError);
    await expect(getToken('invalid-json-aud')).rejects.toThrow(/malformed response.*invalid JSON/);
  });

  it('throws a clear UpstreamError, not a raw TypeError, when the IAM response body is valid JSON but not an object', async () => {
    nextResponse = async () =>
      new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
    const { getToken } = makeProvider();
    await expect(getToken('null-body-aud')).rejects.toBeInstanceOf(UpstreamError);
  });

  it('NaN and null in the same customClaims position no longer collide on the same cache key', async () => {
    const { getToken } = makeProvider();
    const before = mintCallCount;
    const withNull = await getToken('nan-null-aud', { limit: null });
    const withNaN = await getToken('nan-null-aud', { limit: Number.NaN });
    expect(withNull).not.toBe(withNaN);
    expect(mintCallCount).toBe(before + 2);
  });

  it('throws a clear TypeError, not a raw stack overflow, for customClaims nested past the depth cap', async () => {
    const { getToken } = makeProvider();
    let deeplyNested: Record<string, unknown> = { done: true };
    for (let i = 0; i < 50; i++) {
      deeplyNested = { nested: deeplyNested };
    }
    await expect(getToken('deep-claims-aud', deeplyNested)).rejects.toThrow(TypeError);
    await expect(getToken('deep-claims-aud', deeplyNested)).rejects.toThrow(/nested too deeply/);
  });

  it('throws a clear TypeError, not a raw stack overflow, for circular customClaims', async () => {
    const { getToken } = makeProvider();
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    await expect(getToken('circular-claims-aud', circular)).rejects.toThrow(TypeError);
    await expect(getToken('circular-claims-aud', circular)).rejects.toThrow(/circular reference/);
  });

  it('does not flag a shared (non-circular) reference used twice in different fields', async () => {
    const { getToken } = makeProvider();
    const shared = { webhook_url: 'https://service.example.com/hook' };
    await expect(getToken('shared-ref-aud', { a: shared, b: shared })).resolves.toBeTypeOf('string');
  });

  describe('missing outbound credentials (clientId/clientSecret undefined)', () => {
    // iamServiceUrl and serviceName are always present -- AuthConfig requires them, since
    // inbound verification depends on them too. Only clientId/clientSecret (the actual OAuth
    // client credentials, needed only for minting) can legitimately be missing.
    function makeProviderWithoutCredentials() {
      return createTokenProvider({
        config: {
          iamServiceUrl: 'https://iam.test.example.com',
          serviceName: 'test-service',
          clientId: undefined,
          clientSecret: undefined,
          outboundTokenMaxTtlSeconds: 3600,
          outboundTokenSafetyMarginSeconds: 30,
        },
        cache: new InMemoryCache(),
        fetchImpl: async () => {
          throw new Error('fetchImpl should never be called when outbound credentials are missing');
        },
      });
    }

    it('createTokenProvider itself does not throw -- construction always succeeds', () => {
      expect(() => makeProviderWithoutCredentials()).not.toThrow();
    });

    it('getToken() throws AuthConfigError naming every missing field, without calling fetchImpl', async () => {
      const { getToken } = makeProviderWithoutCredentials();
      await expect(getToken('some-aud')).rejects.toBeInstanceOf(AuthConfigError);
      await expect(getToken('some-aud')).rejects.toThrow(/clientId.*clientSecret/s);
    });

    it('getToken() throws even for an aud that would otherwise be a cache hit -- credentials are checked first', async () => {
      const cache = new InMemoryCache();
      await cache.set('iam_token:already-cached-aud', 'stale-token', 60);
      const { getToken } = createTokenProvider({
        config: {
          iamServiceUrl: 'https://iam.test.example.com',
          serviceName: 'test-service',
          clientId: undefined,
          clientSecret: undefined,
          outboundTokenMaxTtlSeconds: 3600,
          outboundTokenSafetyMarginSeconds: 30,
        },
        cache,
      });
      await expect(getToken('already-cached-aud')).rejects.toBeInstanceOf(AuthConfigError);
    });

    it('naming just one missing field (partial credentials) still throws, listing only what is missing', async () => {
      const { getToken } = createTokenProvider({
        config: {
          iamServiceUrl: 'https://iam.test.example.com',
          serviceName: 'test-service',
          clientId: 'test-client-id',
          clientSecret: undefined, // only this one is missing
          outboundTokenMaxTtlSeconds: 3600,
          outboundTokenSafetyMarginSeconds: 30,
        },
        cache: new InMemoryCache(),
      });
      let caught: unknown;
      try {
        await getToken('some-aud');
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(AuthConfigError);
      const message = (caught as Error).message;
      expect(message).toMatch(/clientSecret/);
      expect(message).not.toMatch(/clientId \(/);
    });
  });
});
