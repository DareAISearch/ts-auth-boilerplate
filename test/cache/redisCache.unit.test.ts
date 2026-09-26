import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { RedisCache } from '../../src/cache/redisCache.js';

class FakeIoredis {
  public execResults: [Error | null, unknown][] | null = [];
  public setCalls: unknown[][] = [];

  async get(_key: string): Promise<string | null> {
    return null;
  }

  async set(...args: unknown[]): Promise<string> {
    this.setCalls.push(args);
    return 'OK';
  }

  async eval(..._args: unknown[]): Promise<number> {
    return 0;
  }

  pipeline() {
    const queued: unknown[][] = [];
    const pipelineObj = {
      set: (...args: unknown[]) => {
        queued.push(args);
        return pipelineObj;
      },
      exec: async () => this.execResults,
    };
    return pipelineObj;
  }

  asRedis(): Redis {
    return this as unknown as Redis;
  }
}

describe('RedisCache-specific behavior', () => {
  it('set() rejects a non-positive ttlSeconds without ever calling the underlying client', async () => {
    const fake = new FakeIoredis();
    const cache = new RedisCache(fake.asRedis());
    await expect(cache.set('k', 'v', 0)).rejects.toBeInstanceOf(RangeError);
    await expect(cache.set('k', 'v', -1)).rejects.toBeInstanceOf(RangeError);
    expect(fake.setCalls.length).toBe(0);
  });

  it('setMany() rejects if any entry has a non-positive ttlSeconds, before issuing the pipeline', async () => {
    const fake = new FakeIoredis();
    const cache = new RedisCache(fake.asRedis());
    await expect(
      cache.setMany([
        { key: 'a', value: '1', ttlSeconds: 60 },
        { key: 'b', value: '2', ttlSeconds: 0 },
      ])
    ).rejects.toBeInstanceOf(RangeError);
  });

  it('setMany() throws when the pipeline reports a per-command failure, instead of resolving silently', async () => {
    const fake = new FakeIoredis();
    fake.execResults = [
      [null, 'OK'],
      [new Error('OOM command not allowed'), null],
    ];
    const cache = new RedisCache(fake.asRedis());
    await expect(
      cache.setMany([
        { key: 'a', value: '1', ttlSeconds: 60 },
        { key: 'b', value: '2', ttlSeconds: 60 },
      ])
    ).rejects.toThrow(/pipeline command failed/);
  });

  it('setMany() resolves normally when every pipelined command succeeds', async () => {
    const fake = new FakeIoredis();
    fake.execResults = [
      [null, 'OK'],
      [null, 'OK'],
    ];
    const cache = new RedisCache(fake.asRedis());
    await expect(
      cache.setMany([
        { key: 'a', value: '1', ttlSeconds: 60 },
        { key: 'b', value: '2', ttlSeconds: 60 },
      ])
    ).resolves.toBeUndefined();
  });

  it('setMany() is a no-op for an empty list and never touches the pipeline', async () => {
    const fake = new FakeIoredis();
    fake.execResults = null; // would make exec()'s result unusable if it were ever called
    const cache = new RedisCache(fake.asRedis());
    await expect(cache.setMany([])).resolves.toBeUndefined();
  });

  it('set() rounds a fractional ttlSeconds up to a valid positive integer for Redis EX', async () => {
    const fake = new FakeIoredis();
    const cache = new RedisCache(fake.asRedis());
    await cache.set('k', 'v', 0.3); // Redis rejects EX 0 outright, and EX must be an integer
    expect(fake.setCalls[0]).toEqual(['k', 'v', 'EX', 1]);
  });

  it('set() rounds a larger fractional ttlSeconds up rather than truncating it down', async () => {
    const fake = new FakeIoredis();
    const cache = new RedisCache(fake.asRedis());
    await cache.set('k', 'v', 4.2);
    expect(fake.setCalls[0]).toEqual(['k', 'v', 'EX', 5]);
  });
});
