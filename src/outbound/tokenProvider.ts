import { createHash } from 'node:crypto';
import type { Cache } from '../cache/types.js';
import type { AuthConfig } from '../config.js';
import { AuthConfigError, UpstreamError } from '../errors.js';
import { httpFetch, type HttpClientOptions } from '../httpClient.js';
import { withSingleFlight } from '../lock/singleFlight.js';

export type FetchImpl = (url: string, options?: HttpClientOptions) => Promise<Response>;

export interface TokenProviderDeps {
  config: Pick<
    AuthConfig,
    | 'iamServiceUrl'
    | 'serviceName'
    | 'clientId'
    | 'clientSecret'
    | 'outboundTokenMaxTtlSeconds'
    | 'outboundTokenSafetyMarginSeconds'
  >;
  cache: Cache;
  fetchImpl?: FetchImpl;
}

export interface TokenProvider {
  getToken(aud: string, customClaims?: Record<string, unknown>): Promise<string>;
}

interface IamTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  expires_at: number;
}

interface OutboundCredentials {
  clientId: string;
  clientSecret: string;
}

// customClaims is caller-supplied and can be arbitrarily shaped -- a depth cap and cycle check
// turn a pathological input into a clear TypeError instead of an uncaught stack overflow.
const MAX_STABLE_STRINGIFY_DEPTH = 20;

function stableStringify(value: unknown, seen: Set<object> = new Set(), depth = 0): string {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : `__nonfinite:${value}`;
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (depth > MAX_STABLE_STRINGIFY_DEPTH) {
    throw new TypeError('customClaims is nested too deeply to cache (max depth exceeded)');
  }
  if (seen.has(value)) {
    throw new TypeError('customClaims contains a circular reference and cannot be cached');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, seen, depth + 1)).join(',')}]`;
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v, seen, depth + 1)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Mints and caches short-lived bearer tokens from an IAM client-credentials endpoint. Cached keyed
 * by both audience (aud) AND customClaims, so different claims requested for the same aud are
 * minted and cached independently. `sub: config.serviceName` is sent automatically on every mint
 * request.
 */
export function createTokenProvider(deps: TokenProviderDeps): TokenProvider {
  const { config, cache } = deps;
  const fetchImpl = deps.fetchImpl ?? httpFetch;

  function requireOutboundConfig(): OutboundCredentials {
    const { clientId, clientSecret } = config;
    if (!clientId || !clientSecret) {
      const missing = [
        !clientId && 'clientId (CLIENT_ID)',
        !clientSecret && 'clientSecret (CLIENT_SECRET)',
      ].filter((v): v is string => Boolean(v));
      throw new AuthConfigError(
        `createTokenProvider: getToken() requires outbound config that wasn't supplied: ${missing.join(', ')}.`
      );
    }
    return { clientId, clientSecret };
  }

  // Fingerprinted by (iamServiceUrl, clientId) so callers sharing one cache can't reuse each
  // other's token.
  function cacheKey(fingerprint: string, aud: string, customClaims?: Record<string, unknown>): string {
    if (customClaims === undefined) return `iam_token:${fingerprint}:${aud}`;
    const hash = createHash('sha256').update(stableStringify(customClaims)).digest('hex');
    return `iam_token:${fingerprint}:${aud}:${hash}`;
  }

  async function mint(
    outbound: OutboundCredentials,
    aud: string,
    key: string,
    customClaims?: Record<string, unknown>
  ): Promise<string> {
    const basicAuth = Buffer.from(`${outbound.clientId}:${outbound.clientSecret}`).toString('base64');
    const exp = Math.floor(Date.now() / 1000) + config.outboundTokenMaxTtlSeconds;

    const response = await fetchImpl(`${config.iamServiceUrl}/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicAuth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        customClaims !== undefined
          ? { aud, sub: config.serviceName, exp, custom_claims: customClaims }
          : { aud, sub: config.serviceName, exp }
      ),
    });

    if (!response.ok) {
      throw new UpstreamError(`IAM token mint failed for aud=${aud}: ${response.status}`);
    }

    let parsedBody: unknown;
    try {
      parsedBody = await response.json();
    } catch {
      throw new UpstreamError(`IAM token mint returned a malformed response for aud=${aud}: invalid JSON`);
    }
    if (typeof parsedBody !== 'object' || parsedBody === null) {
      throw new UpstreamError(
        `IAM token mint returned a malformed response for aud=${aud}: expected a JSON object`
      );
    }
    const body = parsedBody as IamTokenResponse;
    if (typeof body.access_token !== 'string' || body.access_token.length === 0) {
      throw new UpstreamError(
        `IAM token mint returned a malformed response for aud=${aud}: missing access_token`
      );
    }
    if (typeof body.expires_in !== 'number' || !Number.isFinite(body.expires_in)) {
      throw new UpstreamError(
        `IAM token mint returned a malformed response for aud=${aud}: invalid expires_in`
      );
    }
    // The IAM service can grant less than the requested exp (policy ceiling, clock skew), so cache
    // for its actual expires_in, not our own max, or we'd risk serving an already-expired token.
    const ttl =
      Math.min(body.expires_in, config.outboundTokenMaxTtlSeconds) - config.outboundTokenSafetyMarginSeconds;
    if (ttl > 0) {
      await cache.set(key, body.access_token, ttl);
    }
    return body.access_token;
  }

  async function getToken(aud: string, customClaims?: Record<string, unknown>): Promise<string> {
    const outbound = requireOutboundConfig();
    const fingerprint = createHash('sha256')
      .update(`${config.iamServiceUrl}|${outbound.clientId}`)
      .digest('hex')
      .slice(0, 16);

    const key = cacheKey(fingerprint, aud, customClaims);
    const cached = await cache.get(key);
    if (cached !== null) return cached;

    return withSingleFlight(
      cache,
      `${key}:lock`,
      () => mint(outbound, aud, key, customClaims),
      () => cache.get(key)
    );
  }

  return { getToken };
}
