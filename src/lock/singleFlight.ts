import type { Cache } from '../cache/types.js';

// Comfortably exceeds httpClient's DEFAULT_TIMEOUT_MS (10s): the lock must outlive the slowest
// legitimate call inside doWork(), or a caller re-acquires it mid-flight and runs duplicate work
// concurrently with the still-in-progress original holder.
const LOCK_TTL_MS = 15_000;
const WAIT_INTERVAL_MS = 200;
const WAIT_ATTEMPTS = 100;

const FAILURE_MARKER_TTL_SECONDS = 2;

function failureMarkerKey(lockKey: string): string {
  return `${lockKey}:failed`;
}

export async function acquireLock(
  cache: Cache,
  lockKey: string,
  ttlMs: number = LOCK_TTL_MS
): Promise<string | null> {
  return cache.acquireLock(lockKey, ttlMs);
}

export async function releaseLock(cache: Cache, lockKey: string, token: string): Promise<void> {
  await cache.releaseLock(lockKey, token);
}

async function releaseLockBestEffort(cache: Cache, lockKey: string, token: string): Promise<void> {
  try {
    await releaseLock(cache, lockKey, token);
  } catch (err) {
    console.warn(`[ts-auth-boilerplate] failed to release single-flight lock "${lockKey}": ${String(err)}`);
  }
}

export async function waitForResult<T>(
  check: () => Promise<T | null>,
  attempts: number = WAIT_ATTEMPTS,
  intervalMs: number = WAIT_INTERVAL_MS
): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const value = await check();
    if (value !== null) return value;
  }
  return null;
}

export interface SingleFlightOptions {
  lockTtlMs?: number;
  waitAttempts?: number;
  waitIntervalMs?: number;
}

/**
 * Runs doWork() under a single-flight lock keyed by lockKey. Callers that lose the race poll
 * pollForCached() for the winner's result instead, bailing out early if the winner reports having
 * failed, and fall through to running doWork() themselves rather than block forever.
 */
export async function withSingleFlight<T>(
  cache: Cache,
  lockKey: string,
  doWork: () => Promise<T>,
  pollForCached: () => Promise<T | null>,
  opts: SingleFlightOptions = {}
): Promise<T> {
  const lockToken = await acquireLock(cache, lockKey, opts.lockTtlMs);
  if (lockToken !== null) {
    let value: T;
    try {
      value = await doWork();
    } catch (err) {
      await cache.set(failureMarkerKey(lockKey), '1', FAILURE_MARKER_TTL_SECONDS).catch(() => undefined);
      await releaseLockBestEffort(cache, lockKey, lockToken);
      throw err;
    }
    await releaseLockBestEffort(cache, lockKey, lockToken);
    return value;
  }

  const attempts = opts.waitAttempts ?? WAIT_ATTEMPTS;
  const intervalMs = opts.waitIntervalMs ?? WAIT_INTERVAL_MS;
  for (let i = 0; i < attempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const value = await pollForCached();
    if (value !== null) return value;
    if ((await cache.get(failureMarkerKey(lockKey))) !== null) break;
  }

  return doWork();
}
