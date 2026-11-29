# ts-auth-boilerplate

Reusable JWT authentication building blocks for services that sit behind an IAM/OAuth2 provider. It handles two directions of trust:

- **Inbound**: verifying bearer tokens presented by callers, against a JWKS endpoint, with a Fastify plugin.
- **Outbound**: minting your own service-to-service bearer tokens from an IAM client-credentials endpoint.

Both directions share a pluggable cache abstraction (in-memory or Redis) and a single-flight lock so that concurrent cache misses — a JWKS refresh, a token mint — collapse into one upstream call instead of a stampede.

## Quick Start

Not on the npm registry yet — install straight from this GitHub repo. Requires Node.js 24+.

```bash
npm install github:DareAISearch/ts-auth-boilerplate#v0.1.1
```

or in `package.json`:

```json
"dependencies": {
  "ts-auth-boilerplate": "github:DareAISearch/ts-auth-boilerplate#v0.1.1"
}
```

Set the required env vars (full list under [Configuration](#configuration)):

```
IAM_SERVICE_URL=https://iam.example.com
SERVICE_NAME=my-service
CLIENT_ID=...       # only if you mint outbound tokens
CLIENT_SECRET=...
REDIS_URL=redis://localhost:6379
```

Enable everything at once — inbound verification with its error handler, outbound minting, and claim checks, all sharing one cache:

```ts
import Fastify from 'fastify';
import Redis from 'ioredis';
import {
  loadAuthConfigFromEnv,
  RedisCache,
  createAuthPlugin,
  createTokenProvider,
  assertClaimMatches,
} from 'ts-auth-boilerplate';

const config = loadAuthConfigFromEnv();
const cache = new RedisCache(new Redis(process.env.REDIS_URL!));
const app = Fastify();

// Passing `app` also registers the library's error handler: HttpError -> {error, message};
// anything else -> a generic 500 that never leaks internal detail.
const { requireAuth } = createAuthPlugin({ app, config, cache });
const { getToken } = createTokenProvider({ config, cache });

app.get('/protected', { preHandler: requireAuth }, async (request) => {
  assertClaimMatches(request.identity, 'tenant_id', request.query.tenant_id);
  const downstreamToken = await getToken('downstream-service');
  return { subject: request.identity?.sub };
});

await app.listen({ port: 3000 });
```

## Installation

```bash
npm install ts-auth-boilerplate
```

Requires Node.js 24 or newer (enforced by a `preinstall` check against `engines.node` in `package.json`).

## Configuration

Configuration is loaded from environment variables via `loadAuthConfigFromEnv`:

```ts
import { loadAuthConfigFromEnv } from 'ts-auth-boilerplate';

const config = loadAuthConfigFromEnv();
```

| Variable                               | Required          | Default | Purpose                                                                                                                                               |
| -------------------------------------- | ----------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAM_SERVICE_URL`                      | yes               | —       | Base URL of the IAM service. JWKS is derived as `${IAM_SERVICE_URL}/.well-known/jwks.json`; outbound tokens are minted at `${IAM_SERVICE_URL}/token`. |
| `SERVICE_NAME`                         | yes               | —       | This service's own identity: the expected `aud` on inbound tokens, and the `sub` it mints outbound tokens as.                                         |
| `JWKS_CACHE_TTL_SECONDS`               | no                | `900`   | Fallback JWKS cache TTL, used when the JWKS response has no usable `Cache-Control: max-age`.                                                          |
| `TOKEN_CACHE_MAX_TTL_SECONDS`          | no                | `300`   | Upper bound on how long a verified inbound token's claims are cached.                                                                                 |
| `CLOCK_TOLERANCE_SECONDS`              | no                | `0`     | Leeway applied to `exp`/`nbf`/`iat` checks.                                                                                                           |
| `CLIENT_ID` / `CLIENT_SECRET`          | only for outbound | —       | OAuth2 client credentials used to mint outbound tokens.                                                                                               |
| `OUTBOUND_TOKEN_MAX_TTL_SECONDS`       | no                | `3600`  | Requested TTL for a minted outbound token.                                                                                                            |
| `OUTBOUND_TOKEN_SAFETY_MARGIN_SECONDS` | no                | `30`    | Subtracted from the IAM's granted `expires_in` before caching, so a token is never served right up to the edge of expiry.                             |
| `REDIS_URL`                            | no                | —       | Not read by the library itself — a convention for your own `RedisCache.fromUrl(...)` call.                                                            |

`loadAuthConfigFromEnv` throws `AuthConfigError` on invalid input rather than exiting the process, since this is a library, not an application.

## Usage

### Inbound verification (Fastify)

```ts
import Fastify from 'fastify';
import { createAuthPlugin, RedisCache, loadAuthConfigFromEnv } from 'ts-auth-boilerplate';
import Redis from 'ioredis';

const config = loadAuthConfigFromEnv();
const cache = new RedisCache(new Redis(process.env.REDIS_URL!));

const { requireAuth } = createAuthPlugin({ config, cache });

const app = Fastify();
app.get('/protected', { preHandler: requireAuth }, async (request) => {
  return { subject: request.identity?.sub };
});
```

`requireAuth` reads the `Authorization: Bearer <token>` header, verifies it against the configured JWKS, and attaches the decoded claims to `request.identity`. A verification failure (bad signature, unknown `kid`, expired token, wrong audience) surfaces as a `401`; a JWKS endpoint or cache-backend outage surfaces as an uncaught error instead, since it isn't a verdict about the caller's token.

### Outbound token issuance

```ts
import { createTokenProvider, loadAuthConfigFromEnv, RedisCache } from 'ts-auth-boilerplate';

const config = loadAuthConfigFromEnv();
const { getToken } = createTokenProvider({ config, cache });

const token = await getToken('downstream-service');
```

Tokens are cached per `(audience, customClaims)` pair and re-minted only once the cache entry expires. A second argument lets you request claims baked into the minted token itself:

```ts
const token = await getToken('downstream-service', { webhook_url: 'https://example.com/hooks/x' });
```

### Claim assertions

`assertClaimMatches` checks a claim on an already-verified identity against a caller-supplied value — for example, confirming that a `webhook_url` in a request body matches the one provisioned onto the caller's own token by the IAM:

```ts
import { assertClaimMatches } from 'ts-auth-boilerplate';

assertClaimMatches(request.identity, 'webhook_url', request.body.webhook_url);
```

Throws `ForbiddenError` (403) on a mismatch. A `suppliedValue` of `undefined` is a no-op; an explicit `null` is still checked.

## Caching

The `Cache` interface (`src/cache/types.ts`) is the storage and locking contract every module in this package is built against:

```ts
interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setMany(entries: CacheSetManyEntry[]): Promise<void>;
  acquireLock(key: string, ttlMs: number): Promise<string | null>;
  releaseLock(key: string, token: string): Promise<void>;
}
```

Two implementations are provided:

- **`RedisCache`** — the reference implementation, backed by a caller-supplied `ioredis` connection (or built directly via `RedisCache.fromUrl(url)`).
- **`InMemoryCache`** — an in-process implementation for tests and single-instance dev/demo use. It does not coordinate across processes, so running multiple replicas against it loses stampede protection (each replica independently fetches JWKS / mints tokens, still correctly, just not deduplicated).

## Single-flight locking

`withSingleFlight` (`src/lock/singleFlight.ts`) is the pattern behind both the JWKS refresh and outbound token mint: one caller acquires a lock and does the work; concurrent callers poll the cache for that result instead of duplicating it, and fall back to doing the work themselves if the lock holder doesn't finish in time. It's exported for reuse in your own cache-miss-prone code paths.

## Project structure

```
src/
  cache/            Cache interface, Redis and in-memory implementations
  jwt/               Inbound JWKS verification
  outbound/          Outbound token minting
  fastify/           Fastify preHandler integration
  lock/              Single-flight locking primitive
  claims.ts          Claim-matching assertion helper
  config.ts          Environment-driven configuration loader
  errors.ts          Error types
  httpClient.ts      Fetch wrapper with timeout and no auto-redirect
  index.ts           Public exports
examples/
  fastify-server/    Self-contained runnable demo (acts as IAM, resource server, and client at once)
test/                Unit and integration tests, mirroring src/
```

## Example

A self-contained demo that plays the role of the IAM service, a resource server, and a client all in one process — no external dependencies needed:

```bash
npm run example
```

## Development

```bash
npm install
npm run build         # compile to dist/
npm test              # run the test suite
npm run typecheck      # type-check src
npm run format         # apply Prettier
```

Redis-backed cache tests only run when `REDIS_URL` is set; otherwise they're skipped and the rest of the suite runs against `InMemoryCache`.
