// Two small guards in front of the chain: a per-client rate limit and a short cache of reads.
// Both live in the process's memory, so on a platform that runs several instances each keeps its
// own count: the limit is per instance, and a stricter one belongs in front of it (the platform's).

/** Fixed windows of a minute, per client, in at most `maxClients` entries. */
export class RateLimiter {
  private readonly windows = new Map<string, { minute: number; count: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;
  private readonly maxClients: number;
  constructor(perMinute: number, now: () => number = Date.now, maxClients = 10_000) {
    this.perMinute = perMinute;
    this.now = now;
    this.maxClients = maxClients;
  }

  /** Whether `client` may make a call now; counts it if so. */
  allow(client: string): boolean {
    const minute = Math.floor(this.now() / 60_000);
    const seen = this.windows.get(client);
    if (!seen || seen.minute !== minute) {
      this.windows.delete(client);
      this.windows.set(client, { minute, count: 1 });
      // oldest entries first: Map keeps insertion order
      while (this.windows.size > this.maxClients) this.windows.delete(this.windows.keys().next().value!);
      return true;
    }
    return ++seen.count <= this.perMinute;
  }

  /** Seconds until the client's window ends. */
  retryAfter(): number {
    return 60 - Math.floor((this.now() % 60_000) / 1000);
  }
}

/** Results kept for `ttlMs`, with one read in flight per key; a failure is never kept. */
export class TtlCache {
  private readonly entries = new Map<string, { at: number; value: Promise<unknown> }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly capacity: number;
  constructor(ttlMs: number, now: () => number = Date.now, capacity = 512) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.capacity = capacity;
  }

  get<T>(key: string, read: () => Promise<T>): Promise<T> {
    const kept = this.entries.get(key);
    if (kept && this.now() - kept.at < this.ttlMs) return kept.value as Promise<T>;
    const value = read();
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), value });
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    value.catch(() => {
      if (this.entries.get(key)?.value === value) this.entries.delete(key);
    });
    return value;
  }
}
