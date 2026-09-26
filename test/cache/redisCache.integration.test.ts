import { describe, it } from 'vitest';
import { RedisCache } from '../../src/cache/redisCache.js';
import { runCacheContractSuite } from './cacheContract.js';

// Opt-in: only runs against a live Redis when REDIS_URL is set, so CI never needs one by default.
const redisUrl = process.env.REDIS_URL;

describe.runIf(redisUrl !== undefined)('RedisCache (integration, requires REDIS_URL)', () => {
  runCacheContractSuite(() => RedisCache.fromUrl(redisUrl as string));

  it('close() releases the connection without throwing', async () => {
    const cache = RedisCache.fromUrl(redisUrl as string);
    await cache.set('close-test-key', 'value', 60);
    await cache.close();
  });
});
