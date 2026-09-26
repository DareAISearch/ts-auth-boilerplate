import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Cache, CacheSetManyEntry } from './types.js';

function monotonicNowMs(): number {
  return performance.now();
}

// Not cross-process: running more than one replica against InMemoryCache silently loses the
// stampede-protection benefit (each replica independently fetches JWKS / mints tokens).
export class InMemoryCache implements Cache {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();

  get size(): number {
    return this.store.size;
  }

  private isLive(key: string): boolean {
    const entry = this.store.get(key);
    return entry !== undefined && entry.expiresAt > monotonicNowMs();
  }

  private sweepExpired(): void {
    const now = monotonicNowMs();
    for (const [key, entry] of this.store) {
      if (entry.expiresAt <= now) this.store.delete(key);
    }
  }

  async get(key: string): Promise<string | null> {
    return this.isLive(key) ? (this.store.get(key)?.value ?? null) : null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) throw new RangeError(`ttlSeconds must be positive, got ${ttlSeconds}`);
    this.sweepExpired();
    this.store.set(key, { value, expiresAt: monotonicNowMs() + ttlSeconds * 1000 });
  }

  async setMany(entries: CacheSetManyEntry[]): Promise<void> {
    for (const entry of entries) {
      if (entry.ttlSeconds <= 0) {
        throw new RangeError(`ttlSeconds must be positive, got ${entry.ttlSeconds} for key "${entry.key}"`);
      }
    }
    this.sweepExpired();
    const now = monotonicNowMs();
    for (const entry of entries) {
      this.store.set(entry.key, { value: entry.value, expiresAt: now + entry.ttlSeconds * 1000 });
    }
  }

  async acquireLock(key: string, ttlMs: number): Promise<string | null> {
    if (this.isLive(key)) return null;
    const token = randomUUID();
    this.store.set(key, { value: token, expiresAt: monotonicNowMs() + ttlMs });
    return token;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const entry = this.store.get(key);
    if (entry && entry.value === token) {
      this.store.delete(key);
    }
  }
}
