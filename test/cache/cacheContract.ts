import { describe, expect, it } from 'vitest';
import type { Cache } from '../../src/cache/types.js';

export function runCacheContractSuite(makeCache: () => Cache): void {
  describe('get/set', () => {
    it('returns null for a missing key', async () => {
      const cache = makeCache();
      expect(await cache.get('missing')).toBeNull();
    });

    it('returns a value that was set', async () => {
      const cache = makeCache();
      await cache.set('k', 'v', 60);
      expect(await cache.get('k')).toBe('v');
    });

    it('expires a value after its TTL elapses', async () => {
      const cache = makeCache();
      await cache.set('k', 'v', 0.05);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await cache.get('k')).toBeNull();
    });
  });

  describe('setMany', () => {
    it('writes every entry so a subsequent get sees all of them', async () => {
      const cache = makeCache();
      await cache.setMany([
        { key: 'a', value: '1', ttlSeconds: 60 },
        { key: 'b', value: '2', ttlSeconds: 60 },
      ]);
      expect(await cache.get('a')).toBe('1');
      expect(await cache.get('b')).toBe('2');
    });

    it('is a no-op for an empty list', async () => {
      const cache = makeCache();
      await expect(cache.setMany([])).resolves.toBeUndefined();
    });
  });

  describe('acquireLock / releaseLock', () => {
    it('succeeds when the key is free and returns a non-empty token', async () => {
      const cache = makeCache();
      const token = await cache.acquireLock('lock:a', 5000);
      expect(typeof token).toBe('string');
      expect(token && token.length).toBeGreaterThan(0);
    });

    it('fails (returns null) when already held', async () => {
      const cache = makeCache();
      const first = await cache.acquireLock('lock:a', 5000);
      expect(first).not.toBeNull();
      const second = await cache.acquireLock('lock:a', 5000);
      expect(second).toBeNull();
    });

    it('succeeds again once the TTL has expired', async () => {
      const cache = makeCache();
      await cache.acquireLock('lock:a', 10);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const second = await cache.acquireLock('lock:a', 5000);
      expect(second).not.toBeNull();
    });

    it('release removes the lock when the token matches (compare-and-delete)', async () => {
      const cache = makeCache();
      const token = await cache.acquireLock('lock:a', 5000);
      await cache.releaseLock('lock:a', token as string);
      const reacquired = await cache.acquireLock('lock:a', 5000);
      expect(reacquired).not.toBeNull();
    });

    it('release does not remove the lock when the token does not match', async () => {
      const cache = makeCache();
      await cache.acquireLock('lock:a', 5000);
      await cache.releaseLock('lock:a', 'wrong-token');
      const second = await cache.acquireLock('lock:a', 5000);
      expect(second).toBeNull();
    });
  });
}
