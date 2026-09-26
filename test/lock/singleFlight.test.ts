import { describe, expect, it } from 'vitest';
import { InMemoryCache } from '../../src/cache/memoryCache.js';
import { acquireLock, releaseLock, waitForResult, withSingleFlight } from '../../src/lock/singleFlight.js';

describe('acquireLock / releaseLock (over a Cache)', () => {
  it('acquireLock succeeds when the key is free and returns a token', async () => {
    const cache = new InMemoryCache();
    const token = await acquireLock(cache, 'lock:a');
    expect(typeof token).toBe('string');
    expect(token && token.length).toBeGreaterThan(0);
  });

  it('acquireLock fails (returns null) when already held', async () => {
    const cache = new InMemoryCache();
    const first = await acquireLock(cache, 'lock:a');
    expect(first).not.toBeNull();
    const second = await acquireLock(cache, 'lock:a');
    expect(second).toBeNull();
  });

  it('acquireLock succeeds again once the TTL has expired', async () => {
    const cache = new InMemoryCache();
    await acquireLock(cache, 'lock:a', 10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = await acquireLock(cache, 'lock:a', 10);
    expect(second).not.toBeNull();
  });

  it('releaseLock removes the lock when the token matches (compare-and-delete)', async () => {
    const cache = new InMemoryCache();
    const token = await acquireLock(cache, 'lock:a');
    await releaseLock(cache, 'lock:a', token as string);
    const reacquired = await acquireLock(cache, 'lock:a');
    expect(reacquired).not.toBeNull();
  });

  it('releaseLock does not remove the lock when the token does not match', async () => {
    const cache = new InMemoryCache();
    await acquireLock(cache, 'lock:a');
    await releaseLock(cache, 'lock:a', 'wrong-token');
    const second = await acquireLock(cache, 'lock:a');
    expect(second).toBeNull();
  });
});

describe('waitForResult', () => {
  it('returns the value as soon as check() produces one', async () => {
    let calls = 0;
    const check = async () => {
      calls += 1;
      return calls >= 3 ? 'ready' : null;
    };
    const result = await waitForResult(check, 10, 1);
    expect(result).toBe('ready');
    expect(calls).toBe(3);
  });

  it('returns null after exhausting all attempts', async () => {
    const result = await waitForResult(async () => null, 3, 1);
    expect(result).toBeNull();
  });
});

describe('withSingleFlight', () => {
  it('winner acquires the lock, runs doWork exactly once, and releases the lock', async () => {
    const cache = new InMemoryCache();
    let doWorkCalls = 0;
    const result = await withSingleFlight(
      cache,
      'lock:x',
      async () => {
        doWorkCalls += 1;
        return 'computed';
      },
      async () => null
    );
    expect(result).toBe('computed');
    expect(doWorkCalls).toBe(1);
    expect(await cache.acquireLock('lock:x', 5000)).not.toBeNull();
  });

  it('a loser that finds a cached value via polling never calls doWork', async () => {
    const cache = new InMemoryCache();
    await cache.acquireLock('lock:x', 5000);
    let doWorkCalls = 0;
    const result = await withSingleFlight(
      cache,
      'lock:x',
      async () => {
        doWorkCalls += 1;
        return 'should not run';
      },
      async () => 'from-cache',
      { waitAttempts: 5, waitIntervalMs: 1 }
    );
    expect(result).toBe('from-cache');
    expect(doWorkCalls).toBe(0);
  });

  it('a loser whose poll times out does the work itself rather than block indefinitely', async () => {
    const cache = new InMemoryCache();
    await cache.acquireLock('lock:x', 5000);
    let doWorkCalls = 0;
    const result = await withSingleFlight(
      cache,
      'lock:x',
      async () => {
        doWorkCalls += 1;
        return 'self-computed';
      },
      async () => null,
      { waitAttempts: 5, waitIntervalMs: 1 }
    );
    expect(result).toBe('self-computed');
    expect(doWorkCalls).toBe(1);
  });

  it('the winner writes a failure marker when doWork throws, still propagates the error, and still releases the lock', async () => {
    const cache = new InMemoryCache();
    await expect(
      withSingleFlight(
        cache,
        'lock:fail',
        async () => {
          throw new Error('boom');
        },
        async () => null
      )
    ).rejects.toThrow('boom');
    expect(await cache.get('lock:fail:failed')).not.toBeNull();
    expect(await cache.acquireLock('lock:fail', 1000)).not.toBeNull();
  });

  it('a loser bails out of polling as soon as it sees a failure marker, instead of waiting out the full budget', async () => {
    const cache = new InMemoryCache();
    const lockKey = 'lock:fail-fast';
    await cache.acquireLock(lockKey, 5000);

    setTimeout(() => {
      void cache.set(`${lockKey}:failed`, '1', 2);
    }, 30);

    let doWorkCalls = 0;
    const start = Date.now();
    const result = await withSingleFlight(
      cache,
      lockKey,
      async () => {
        doWorkCalls += 1;
        return 'self-computed';
      },
      async () => null,
      { waitAttempts: 50, waitIntervalMs: 10 }
    );
    const elapsed = Date.now() - start;

    expect(result).toBe('self-computed');
    expect(doWorkCalls).toBe(1);
    expect(elapsed).toBeLessThan(250);
  });
});
