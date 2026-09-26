import { exportJWK, generateKeyPair, SignJWT, type GenerateKeyPairResult, type JWK } from 'jose';

type SigningKey = GenerateKeyPairResult['privateKey'];

export interface TestKeyPair {
  kid: string;
  publicKey: GenerateKeyPairResult['publicKey'];
  privateKey: SigningKey;
  jwk: JWK;
}

export async function generateTestKeyPair(kid: string): Promise<TestKeyPair> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = kid;
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  return { kid, publicKey, privateKey, jwk };
}

export interface SignTestTokenOptions {
  claims?: Record<string, unknown>;
  audience?: string;
  expiresIn?: string;
  kid?: string;
  signingKey?: SigningKey;
}

export async function signTestToken(pair: TestKeyPair, options: SignTestTokenOptions = {}): Promise<string> {
  const {
    claims = {},
    audience = 'test-service',
    expiresIn = '5m',
    kid = pair.kid,
    signingKey = pair.privateKey,
  } = options;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuedAt()
    .setAudience(audience)
    .setExpirationTime(expiresIn)
    .sign(signingKey);
}
