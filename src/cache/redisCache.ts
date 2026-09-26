import { randomUUID } from 'node:crypto';
import { Redis as RedisClient, type Redis, type RedisOptions } from 'ioredis';
import type { Cache, CacheSetManyEntry } from './types.js';

function toRedisTtlSeconds(ttlSeconds: number): number {
  return Math.max(1, Math.ceil(ttlSeconds));
}

// Compare-and-delete: only removes the lock if it still holds our token, so a lock that already
// expired and was re-acquired by someone else is never deleted out from under them.
const RELEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export class RedisCache implements Cache {
  private readonly redis: Redis;

  constructor(redis: Redis) {
    this.redis = redis;
  }

  static fromUrl(url: string, options?: RedisOptions): RedisCache {
    return new RedisCache(options ? new RedisClient(url, options) : new RedisClient(url));
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) throw new RangeError(`ttlSeconds must be positive, got ${ttlSeconds}`);
    await this.redis.set(key, value, 'EX', toRedisTtlSeconds(ttlSeconds));
  }

  async setMany(entries: CacheSetManyEntry[]): Promise<void> {
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (entry.ttlSeconds <= 0) {
        throw new RangeError(`ttlSeconds must be positive, got ${entry.ttlSeconds} for key "${entry.key}"`);
      }
    }
    const pipeline = this.redis.pipeline();
    for (const entry of entries) {
      pipeline.set(entry.key, entry.value, 'EX', toRedisTtlSeconds(entry.ttlSeconds));
    }
    const results = await pipeline.exec();
    // ioredis resolves exec() with a per-command [error, result] tuple instead of rejecting, so a
    // partial write must be checked for explicitly.
    const failed = results?.find(([err]) => err !== null);
    if (failed) {
      throw new Error(`RedisCache.setMany: pipeline command failed: ${failed[0]?.message}`);
    }
  }

  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    const token = randomUUID();
    const result = await this.redis.set(key, token, 'PX', ttlMs, 'NX');
    return result === 'OK' ? token : null;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    await this.redis.eval(RELEASE_SCRIPT, 1, key, token);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
