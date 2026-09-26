import { createHash } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';
import type { Cache } from '../cache/types.js';
import type { AuthConfig } from '../config.js';
import { AuthError, JwksUnavailableError } from '../errors.js';
import { httpFetch, type HttpClientOptions } from '../httpClient.js';
import { withSingleFlight } from '../lock/singleFlight.js';

export type FetchImpl = (url: string, options?: HttpClientOptions) => Promise<Response>;

export interface JwtVerifierDeps {
  config: Pick<
    AuthConfig,
    'jwksUrl' | 'serviceName' | 'jwksCacheTtlSeconds' | 'tokenCacheMaxTtlSeconds' | 'clockToleranceSeconds'
  >;
  cache: Cache;
  fetchImpl?: FetchImpl;
}

export interface JwtVerifier {
  verify(token: string): Promise<JWTPayload>;
}

function parseMaxAgeSeconds(cacheControl: string | null): number | null {
  if (!cacheControl) return null;
  for (const directive of cacheControl.split(',')) {
    const eqIndex = directive.indexOf('=');
    const rawName = eqIndex === -1 ? directive : directive.slice(0, eqIndex);
    const rawValue = eqIndex === -1 ? '' : directive.slice(eqIndex + 1);
    if (rawName.trim().toLowerCase() !== 'max-age') continue;
    const trimmedValue = rawValue.trim();
    if (!/^-?\d+$/.test(trimmedValue)) continue;
    const seconds = Number.parseInt(trimmedValue, 10);
    if (Number.isFinite(seconds) && seconds > 0) return seconds;
  }
  return null;
}

/**
 * Verifies inbound JWTs against an IAM service's JWKS. A `kid` not found in the currently-cached
 * document is rejected immediately as unknown -- it is deliberately NOT retried against a fresh
 * fetch, so a key rotated on the IAM side is only picked up once the local JWKS cache TTL lapses.
 */
export function createJwtVerifier(deps: JwtVerifierDeps): JwtVerifier {
  const { config, cache } = deps;
  const fetchImpl = deps.fetchImpl ?? httpFetch;

  const verifierFingerprint = createHash('sha256')
    .update(`${config.jwksUrl}|${config.serviceName}`)
    .digest('hex')
    .slice(0, 16);

  // Keyed on the token's hash, not the token itself -- raw bearer tokens shouldn't end up sitting
  // in cache keys where they'd be visible to anyone who can inspect the keyspace.
  function tokenCacheKey(token: string): string {
    return `tok:${verifierFingerprint}:${createHash('sha256').update(token).digest('hex')}`;
  }

  function jwksDocumentCacheKey(): string {
    return `jwks:document:${verifierFingerprint}`;
  }

  function jwksRefreshLockKey(): string {
    return `jwks:refresh:lock:${verifierFingerprint}`;
  }

  async function fetchAndCacheJwks(): Promise<JWK[]> {
    const response = await fetchImpl(config.jwksUrl);
    if (!response.ok) {
      throw new JwksUnavailableError(`JWKS fetch failed: ${response.status}`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new JwksUnavailableError('JWKS response is missing a valid keys array');
    }
    if (typeof body !== 'object' || body === null || !Array.isArray((body as { keys?: unknown }).keys)) {
      throw new JwksUnavailableError('JWKS response is missing a valid keys array');
    }
    const keys = (body as { keys: JWK[] }).keys;

    const ttlSeconds =
      parseMaxAgeSeconds(response.headers.get('cache-control')) ?? config.jwksCacheTtlSeconds;
    await cache.set(jwksDocumentCacheKey(), JSON.stringify(keys), ttlSeconds);
    return keys;
  }

  async function getJwks(): Promise<JWK[]> {
    const cached = await cache.get(jwksDocumentCacheKey());
    if (cached !== null) return JSON.parse(cached) as JWK[];

    return withSingleFlight<JWK[]>(cache, jwksRefreshLockKey(), fetchAndCacheJwks, async () => {
      const value = await cache.get(jwksDocumentCacheKey());
      return value !== null ? (JSON.parse(value) as JWK[]) : null;
    });
  }

  async function verify(token: string): Promise<JWTPayload> {
    const cacheKey = tokenCacheKey(token);
    const cached = await cache.get(cacheKey);
    if (cached !== null) return JSON.parse(cached) as JWTPayload;

    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      throw new AuthError('malformed token');
    }
    const kid: unknown = header.kid;
    if (!kid) throw new AuthError('token header missing kid');
    if (typeof kid !== 'string') throw new AuthError('token header kid must be a string');

    const jwks = await getJwks();
    // Skip non-object entries instead of crashing the lookup (mirrors py's isinstance(k, dict)).
    const jwk = jwks.find(
      (k): k is JWK => k !== null && typeof k === 'object' && !Array.isArray(k) && k.kid === kid
    );
    if (jwk === undefined) throw new AuthError(`unknown kid: ${kid}`);
    // Defense-in-depth against a non-RSA JWK (mirrors py's isinstance(public_key, RSAPublicKey)).
    if (jwk.kty !== 'RSA') throw new AuthError(`JWK for kid ${kid} is not an RSA key`);

    let payload: JWTPayload;
    try {
      const key = await importJWK(jwk, 'RS256');
      ({ payload } = await jwtVerify(token, key, {
        audience: config.serviceName,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'aud'],
        clockTolerance: config.clockToleranceSeconds,
      }));
    } catch (err) {
      throw new AuthError(err instanceof Error ? err.message : 'token verification failed');
    }

    // Bounded by both the token's own expiry and a hard cap: a cached verdict never outlives the
    // token it was computed for.
    const ttl = Math.min((payload.exp ?? 0) - Math.floor(Date.now() / 1000), config.tokenCacheMaxTtlSeconds);
    if (ttl > 0) {
      await cache.set(cacheKey, JSON.stringify(payload), ttl);
    }

    return payload;
  }

  return { verify };
}
