import { z } from 'zod';
import { AuthConfigError } from './errors.js';

const authEnvSchema = z.object({
  IAM_SERVICE_URL: z.string().min(1, 'IAM_SERVICE_URL is required'),
  SERVICE_NAME: z.string().min(1, 'SERVICE_NAME is required'),

  JWKS_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(900),
  TOKEN_CACHE_MAX_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().nonnegative().default(0),

  CLIENT_ID: z.string().min(1).optional(),
  CLIENT_SECRET: z.string().min(1).optional(),
  OUTBOUND_TOKEN_MAX_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  OUTBOUND_TOKEN_SAFETY_MARGIN_SECONDS: z.coerce.number().int().nonnegative().default(30),
});

export interface AuthConfig {
  iamServiceUrl: string;
  jwksUrl: string;
  serviceName: string;
  jwksCacheTtlSeconds: number;
  tokenCacheMaxTtlSeconds: number;
  clockToleranceSeconds: number;

  clientId: string | undefined;
  clientSecret: string | undefined;
  outboundTokenMaxTtlSeconds: number;
  outboundTokenSafetyMarginSeconds: number;
}

export function loadAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const parsed = authEnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new AuthConfigError(`Invalid auth environment configuration: ${details}`);
  }

  const e = parsed.data;
  const iamServiceUrl = e.IAM_SERVICE_URL.replace(/\/+$/, '');

  return {
    iamServiceUrl,
    jwksUrl: `${iamServiceUrl}/.well-known/jwks.json`,
    serviceName: e.SERVICE_NAME,
    jwksCacheTtlSeconds: e.JWKS_CACHE_TTL_SECONDS,
    tokenCacheMaxTtlSeconds: e.TOKEN_CACHE_MAX_TTL_SECONDS,
    clockToleranceSeconds: e.CLOCK_TOLERANCE_SECONDS,

    clientId: e.CLIENT_ID,
    clientSecret: e.CLIENT_SECRET,
    outboundTokenMaxTtlSeconds: e.OUTBOUND_TOKEN_MAX_TTL_SECONDS,
    outboundTokenSafetyMarginSeconds: e.OUTBOUND_TOKEN_SAFETY_MARGIN_SECONDS,
  };
}
