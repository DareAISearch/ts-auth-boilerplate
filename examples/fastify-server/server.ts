import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import Fastify from 'fastify';
import { assertClaimMatches, createAuthPlugin, createTokenProvider, InMemoryCache } from '../../src/index.js';

const SERVICE_NAME = 'example-service';
const PORT = 3210;
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function main(): Promise<void> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'demo-kid';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  const app = Fastify({ logger: false });
  const cache = new InMemoryCache();

  app.get('/.well-known/jwks.json', async () => ({ keys: [jwk] }));

  app.post('/token', async (request, reply) => {
    const body = request.body as {
      aud: string;
      sub?: string;
      exp: number;
      custom_claims?: Record<string, unknown>;
    };
    const accessToken = await new SignJWT({ ...body.custom_claims, sub: body.sub })
      .setProtectedHeader({ alg: 'RS256', kid: 'demo-kid' })
      .setIssuedAt()
      .setAudience(body.aud)
      .setExpirationTime('1h')
      .sign(privateKey);
    // RFC 6749 §5.1: token responses must not be cached.
    return reply
      .header('Cache-Control', 'no-store')
      .header('Pragma', 'no-cache')
      .send({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600, expires_at: 0 });
  });

  const { requireAuth } = createAuthPlugin({
    app,
    config: {
      jwksUrl: `${BASE_URL}/.well-known/jwks.json`,
      serviceName: SERVICE_NAME,
      jwksCacheTtlSeconds: 900,
      tokenCacheMaxTtlSeconds: 300,
      clockToleranceSeconds: 0,
    },
    cache,
  });

  app.post('/protected', { preHandler: requireAuth }, async (request) => {
    const body = request.body as { webhook_url?: string };
    assertClaimMatches(request.identity, 'webhook_url', body.webhook_url);
    return { sub: request.identity?.sub, aud: request.identity?.aud };
  });

  await app.listen({ port: PORT, host: '127.0.0.1' });
  console.log(`Demo server listening on ${BASE_URL}`);

  const { getToken } = createTokenProvider({
    config: {
      iamServiceUrl: BASE_URL,
      serviceName: SERVICE_NAME,
      clientId: 'example-client',
      clientSecret: 'unused-in-this-demo',
      outboundTokenMaxTtlSeconds: 3600,
      outboundTokenSafetyMarginSeconds: 30,
    },
    cache,
  });

  const webhookUrl = 'https://example.com/webhooks/demo';
  const token = await getToken(SERVICE_NAME, { webhook_url: webhookUrl });
  console.log('Minted outbound token for aud=%s', SERVICE_NAME);

  const ok = await fetch(`${BASE_URL}/protected`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhook_url: webhookUrl }),
  });
  console.log('Matching webhook_url -> status', ok.status, await ok.json());

  const mismatch = await fetch(`${BASE_URL}/protected`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ webhook_url: 'https://someone-else.example.com/hook' }),
  });
  console.log('Mismatched webhook_url -> status', mismatch.status);

  const noAuth = await fetch(`${BASE_URL}/protected`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  console.log('Missing Authorization header -> status', noAuth.status);

  await app.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
