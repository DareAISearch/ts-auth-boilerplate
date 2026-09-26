export type { AuthConfig } from './config.js';
export { loadAuthConfigFromEnv } from './config.js';

export {
  AuthConfigError,
  AuthError,
  ForbiddenError,
  HttpError,
  JwksUnavailableError,
  UnauthorizedError,
  UpstreamError,
} from './errors.js';

export { httpFetch } from './httpClient.js';
export type { HttpClientOptions } from './httpClient.js';

export { assertClaimMatches } from './claims.js';

export type { Cache, CacheSetManyEntry } from './cache/types.js';
export { RedisCache } from './cache/redisCache.js';
export { InMemoryCache } from './cache/memoryCache.js';

export { acquireLock, releaseLock, waitForResult, withSingleFlight } from './lock/singleFlight.js';
export type { SingleFlightOptions } from './lock/singleFlight.js';

export { createJwtVerifier } from './jwt/jwtVerifier.js';
export type { FetchImpl, JwtVerifier, JwtVerifierDeps } from './jwt/jwtVerifier.js';

export { createTokenProvider } from './outbound/tokenProvider.js';
export type { TokenProvider, TokenProviderDeps } from './outbound/tokenProvider.js';

export { createAuthPlugin, registerHttpErrorHandler } from './fastify/authPlugin.js';
export type { AuthPlugin, AuthPluginDeps } from './fastify/authPlugin.js';
