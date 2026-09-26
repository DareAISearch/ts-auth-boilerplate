export interface CacheSetManyEntry {
  key: string;
  value: string;
  ttlSeconds: number;
}

export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  setMany(entries: CacheSetManyEntry[]): Promise<void>;
  acquireLock(key: string, ttlMs: number): Promise<string | null>;
  releaseLock(key: string, token: string): Promise<void>;
}
