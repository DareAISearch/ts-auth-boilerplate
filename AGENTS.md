# ts-auth-boilerplate

TypeScript library for service-to-service auth in DareAISearch's Fastify 5 services. **Inbound:** verifies RS256
M2M JWTs issued by iam-service (JWKS fetch + cache, `aud` = this service). **Outbound:** mints and caches
client-credentials tokens from iam-service per audience. Both share a pluggable `Cache` (Redis or in-memory) with
single-flight locks against stampedes. Not on npm; consumers install it from a GitHub tag. Python twin:
`py-auth-boilerplate`.

## Stack

Node `>=24` (`.nvmrc` 24.21.0; `preinstall` runs `scripts/check-node-engine.mjs` and fails on older Node), ESM,
TypeScript `^7.0.2` (strict, `nodenext`). Deps: `jose ^6.2.12`, `ioredis ^6.0.0`, `zod ^4.6.5`; peer `fastify ^5`.
Tests: vitest `^5.0.2`. Prettier `^3.9.9` (`.prettierrc.json`: single quotes, width 110, `es5` commas).
`prepare` builds `dist/` on install from git.

## Public API (`src/index.ts` is the only export path)

| Export | Signature | Purpose |
|---|---|---|
| `loadAuthConfigFromEnv` | `(env = process.env) => AuthConfig` | zod-parse env (below); throws `AuthConfigError`. Derives `jwksUrl = <IAM_SERVICE_URL>/.well-known/jwks.json` |
| `AuthConfig` (type) | `{iamServiceUrl, jwksUrl, serviceName, jwksCacheTtlSeconds, tokenCacheMaxTtlSeconds, clockToleranceSeconds, clientId?, clientSecret?, outboundTokenMaxTtlSeconds, outboundTokenSafetyMarginSeconds}` | |
| `createAuthPlugin` | `({app, config, cache, fetchImpl?}) => {requireAuth(req, reply), verify(token)}` | Fastify preHandler `requireAuth`: needs `Authorization: Bearer …`, sets `request.identity` (JWTPayload). `AuthError` → 401 (reason only logged); infra errors propagate as 500. **Also calls `registerHttpErrorHandler(app)`** |
| `registerHttpErrorHandler` | `(app) => void` | `app.setErrorHandler`: `HttpError` → `{error: code, message}`; anything else → logged + `500 {error:'internal_server_error'}` |
| `createJwtVerifier` | `({config, cache, fetchImpl?}) => {verify(token): Promise<JWTPayload>}` | RS256 only, requires `exp` + `aud`, `aud == SERVICE_NAME`, `clockTolerance`; **no `iss` check**; unknown `kid` rejected without refetch; JWK must be `kty: RSA`. Verdict cached `min(exp-now, TOKEN_CACHE_MAX_TTL_SECONDS)` |
| `createTokenProvider` | `({config, cache, fetchImpl?}) => {getToken(aud, customClaims?)}` | `POST <IAM>/token` with Basic `CLIENT_ID:CLIENT_SECRET`, body `{aud, sub: SERVICE_NAME, exp: now+OUTBOUND_TOKEN_MAX_TTL_SECONDS, custom_claims?}`. Caches for `min(expires_in, max) - safety margin`, keyed per aud + hash of customClaims. Missing creds → `AuthConfigError`; non-2xx / bad body → `UpstreamError` |
| `assertClaimMatches` | `(identity, claimName, suppliedValue) => void` | `undefined` = no-op; otherwise strict `!==` vs `identity[claimName]` → `ForbiddenError` (403). Used e.g. to pin `webhook_url` |
| `RedisCache` | `new RedisCache(ioredis)`, `RedisCache.fromUrl(url, opts?)`, `close()` | `SET … EX` (seconds, ceil, min 1), locks `SET NX PX` + Lua compare-and-delete |
| `InMemoryCache` | `new InMemoryCache()`, `.size` | per-process only (no cross-replica stampede protection) |
| `Cache`, `CacheSetManyEntry` (types) | `get`, `set(key, value, ttlSeconds)`, `setMany`, `acquireLock(key, ttlMs)`, `releaseLock(key, token)` | bring your own backend |
| `withSingleFlight` | `(cache, lockKey, doWork, pollForCached, {lockTtlMs?, waitAttempts?, waitIntervalMs?}?)` | lock TTL 15 s, losers poll 100 × 200 ms, bail early on a 2 s `:failed` marker, then run `doWork` themselves |
| `acquireLock`, `releaseLock`, `waitForResult` | low-level helpers | |
| `httpFetch` | `(url, {timeoutMs=10000, ...RequestInit})` | fetch with timeout, `redirect: 'manual'` |
| Errors | `HttpError(statusCode, message, code)`, `UnauthorizedError` (401 `unauthorized`), `ForbiddenError` (403 `forbidden`), `AuthError`, `JwksUnavailableError`, `UpstreamError`, `AuthConfigError` | only `HttpError` subclasses become 4xx |
| Types | `AuthPlugin`, `AuthPluginDeps`, `JwtVerifier`, `JwtVerifierDeps`, `FetchImpl`, `TokenProvider`, `TokenProviderDeps`, `HttpClientOptions`, `SingleFlightOptions` | |

Redis key prefixes (fingerprinted per IAM URL + service or client id): `tok:<fp>:<sha256(token)>`,
`jwks:document:<fp>`, `jwks:refresh:lock:<fp>`, `iam_token:<fp>:<aud>[:<claims hash>]` (+ `:lock`, `:lock:failed`).

## Environment variables (read by `loadAuthConfigFromEnv`)

| Var | Default | Meaning |
|---|---|---|
| `IAM_SERVICE_URL` | required | iam-service base URL (JWKS + `/token`) |
| `SERVICE_NAME` | required | expected inbound `aud`; sent as `sub` when minting (IAM ignores it and uses the client name) |
| `JWKS_CACHE_TTL_SECONDS` | 900 | JWKS cache TTL when the response has no `Cache-Control: max-age` |
| `TOKEN_CACHE_MAX_TTL_SECONDS` | 300 | cap on cached inbound verdicts |
| `CLOCK_TOLERANCE_SECONDS` | 0 | leeway on exp/nbf/iat |
| `CLIENT_ID`, `CLIENT_SECRET` | optional | IAM client credentials (only for `getToken`) |
| `OUTBOUND_TOKEN_MAX_TTL_SECONDS` | 3600 | requested `exp` and cache cap for outbound tokens |
| `OUTBOUND_TOKEN_SAFETY_MARGIN_SECONDS` | 30 | refresh this long before expiry |

`REDIS_URL` appears in `.env.example` but the library never reads it; consumers pass it to `RedisCache.fromUrl`.

## Install, pin, release

- Consumers: `"ts-auth-boilerplate": "github:DareAISearch/ts-auth-boilerplate#v0.1.0"` in `dependencies`
  (npm clones the tag and runs `prepare` → `tsc`). Requires GitHub access to the DareAISearch org.
- Release (inferred, no script or CHANGELOG in repo): bump `version` in `package.json`, run the checks, commit, tag
  `vX.Y.Z` on `main`, push the tag, then bump the `#vX.Y.Z` in each consumer and `npm install` there. Never move a
  published tag. Keep `py-auth-boilerplate` in step for behaviour changes.
- Only tag: `v0.1.0` (= HEAD, "Initial public release").

## Consumers (all pin `#v0.1.0`)

`D:\dais\dev\dareaisearch-api`, `services/meetings/meeting-service-api`, `services/platform/lead-service`,
`services/platform/messaging-service`, `services/platform/url-shortening-service`,
`services/platform/web-data-engine`, `services/search-score/search-score-api`. The Nuxt BFFs on Cloudflare Workers
cannot use it (Node `crypto`, ioredis); each has its own IAM client in `server/utils`.

## Repo map

```
src/index.ts                 # public exports
src/config.ts                # env schema (zod) -> AuthConfig
src/errors.ts                # HttpError family + non-HTTP errors
src/jwt/jwtVerifier.ts       # JWKS cache + RS256 verify + verdict cache
src/outbound/tokenProvider.ts# IAM client-credentials mint + cache
src/fastify/authPlugin.ts    # requireAuth preHandler, error handler, FastifyRequest.identity augmentation
src/cache/{types,redisCache,memoryCache}.ts
src/lock/singleFlight.ts     # stampede protection
src/claims.ts, src/httpClient.ts
test/**                      # vitest, mirrors src/; test/cache/cacheContract.ts runs the same suite on every Cache
test/fixtures/keys.ts        # RSA test keys / JWKS builders
examples/fastify-server/server.ts  # runnable example (`npm run example`)
```

## Run & check

```bash
npm install            # Node 24+
npm run build          # clean + tsc -> dist/
npm test               # vitest run; Redis integration suite only when REDIS_URL is set
npm run typecheck      # src
npm run typecheck:test # tests (tsconfig.test.json)
npm run format:check   # prettier
```

## TS / Py parity differences

- Error handler: TS replaces Fastify's whole error handler (unknown errors → JSON 500); Py registers a handler for
  `HttpError` only and leaves FastAPI's defaults for everything else.
- `requireAuth` returns nothing and sets `request.identity`; Py `require_auth` is a `Depends` that returns the
  claims dict and sets `request.state.identity`.
- `assertClaimMatches` treats `undefined` as "not supplied" and compares with `!==`; Py uses an `UNSET` sentinel
  and `!=` (so `1 == 1.0` passes in Py).
- `RedisCache` TTLs use `EX` seconds (ceil); Py uses `PX` milliseconds since v0.1.4. `close()` vs `aclose()`.
- Non-finite numbers in `customClaims`: TS hashes them as `__nonfinite:<v>` and sends `null`; Py hashes `NaN`/
  `Infinity` literals and sends `null`. TS also detects cycles explicitly.
- Py checks the key with `isinstance(RSAPublicKey)`; TS checks `jwk.kty === 'RSA'`.

## Gotchas

- `createAuthPlugin` overwrites the app's error handler; Fastify schema validation errors are not `HttpError` and
  come back as 500 unless the consumer handles them. ts-async-contract's hooks reply directly for this reason.
- No issuer check (kb gaps #8); no scope or `sub` checks; per-route caller rules are the consumer's job.
- A rotated key is only seen after the JWKS cache expires (IAM delays signing with a new key by 30 min to cover this).
- `InMemoryCache` gives no cross-replica stampede protection.
- `console.warn` is used for verify failures and lock-release failures (not the Fastify logger).

## Related docs

`D:\dais\services\docs\dareaisearch-kb\auth.md`, `services\platform-core.md`, `gaps-and-risks.md` (#8, #9, #12);
sibling `D:\dais\services\libs\py-auth-boilerplate`; `D:\dais\services\platform\iam-service`; `README.md` here.
