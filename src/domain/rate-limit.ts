import type { Clock } from './clock.js';

/** Per-agent token bucket. In-process; run one instance per agent pool or put a shared limiter in front. */
export class RateLimiter {
  /** Insertion order = least recently used first (refreshed on every take), so eviction is O(1). */
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly perMinute: number,
    private readonly clock: Clock,
    /** Bound on tracked identities (e.g. many ephemeral JWT subjects). */
    private readonly maxBuckets = 10_000,
  ) {}

  /** True when `key` could take a token now; consumes nothing and does not refresh recency. */
  peek(key: string): boolean {
    const b = this.buckets.get(key);
    if (!b) return true;
    const refill = ((this.clock.now().getTime() - b.at) / 60_000) * this.perMinute;
    return Math.min(this.perMinute, b.tokens + refill) >= 1;
  }

  take(key: string): boolean {
    const now = this.clock.now().getTime();
    const existing = this.buckets.get(key);
    if (existing) this.buckets.delete(key);
    else if (this.buckets.size >= this.maxBuckets) {
      const lru = this.buckets.keys().next().value;
      if (lru !== undefined) this.buckets.delete(lru);
    }
    const b = existing ?? { tokens: this.perMinute, at: now };
    const refill = ((now - b.at) / 60_000) * this.perMinute;
    b.tokens = Math.min(this.perMinute, b.tokens + refill);
    b.at = now;
    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    this.buckets.set(key, b);
    return allowed;
  }

  size(): number {
    return this.buckets.size;
  }

  /** Least recently used key (test/diagnostic helper). */
  oldestKey(): string | undefined {
    return this.buckets.keys().next().value;
  }
}
