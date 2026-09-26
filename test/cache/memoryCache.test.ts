import { describe, expect, it } from 'vitest';
import { InMemoryCache } from '../../src/cache/memoryCache.js';
import { runCacheContractSuite } from './cacheContract.js';

runCacheContractSuite(() => new InMemoryCache());

describe('InMemoryCache-specific behavior', () => {
  it('set() rejects a non-positive ttlSeconds', async () => {
    const cache = new InMemoryCache();
    await expect(cache.set('k', 'v', 0)).rejects.toBeInstanceOf(RangeError);
    await expect(cache.set('k', 'v', -1)).rejects.toBeInstanceOf(RangeError);
  });

  it('setMany() rejects if any entry has a non-positive ttlSeconds, and writes nothing', async () => {
    const cache = new InMemoryCache();
    await expect(
      cache.setMany([
        { key: 'a', value: '1', ttlSeconds: 60 },
        { key: 'b', value: '2', ttlSeconds: 0 },
      ])
    ).rejects.toBeInstanceOf(RangeError);
    expect(await cache.get('a')).toBeNull();
  });

  it('sweeps expired entries out of the underlying store on the next write, not just on read', async () => {
    const cache = new InMemoryCache();
    for (let i = 0; i < 5; i++) {
      await cache.set(`short-${i}`, 'v', 0.02);
    }
    expect(cache.size).toBe(5);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await cache.get('short-0')).toBeNull();
    expect(cache.size).toBe(5);
    await cache.set('trigger', 'v', 60);
    expect(cache.size).toBe(1);
  });
});
