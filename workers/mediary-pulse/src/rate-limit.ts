export const PULSE_IP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 60 minutes
export const PULSE_IP_RATE_LIMIT_MAX = 6; // max 6 POSTs per 60 minutes per IP
export const MAX_RATE_BUCKETS = 5_000;

export const MAX_ISOLATE_DEDUP_ENTRIES = 5_000;
export const MAX_D1_BATCHES_PER_ISOLATE_MINUTE = 120;

interface RateBucket {
  resetAtMs: number;
  count: number;
}

/**
 * Pure in-memory per-IP fixed-window rate limiter inside the Worker isolate.
 * Client IP is ONLY used transiently in isolate RAM and NEVER written to D1 or logs.
 * When full of active buckets, evicts ONLY expired buckets so IP churn cannot reset
 * active rate-limit counters.
 */
export class IsolateRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();
  private fullUntilMs = 0;

  constructor(private readonly maxBuckets: number = MAX_RATE_BUCKETS) {}

  check(
    ip: string,
    nowMs: number,
    limit: number = PULSE_IP_RATE_LIMIT_MAX,
    windowMs: number = PULSE_IP_RATE_LIMIT_WINDOW_MS,
  ): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const existing = this.buckets.get(ip);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (!existing && this.buckets.size >= this.maxBuckets) {
        if (nowMs < this.fullUntilMs) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((this.fullUntilMs - nowMs) / 1000)),
          };
        }
        let earliestResetMs = nowMs + windowMs;
        for (const [k, bucket] of this.buckets) {
          if (nowMs >= bucket.resetAtMs) {
            this.buckets.delete(k);
          } else if (bucket.resetAtMs < earliestResetMs) {
            earliestResetMs = bucket.resetAtMs;
          }
        }
        if (this.buckets.size >= this.maxBuckets) {
          this.fullUntilMs = earliestResetMs;
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((earliestResetMs - nowMs) / 1000)),
          };
        }
        this.fullUntilMs = 0;
      }
      this.buckets.set(ip, { resetAtMs: nowMs + windowMs, count: 1 });
      return { allowed: true };
    }

    if (existing.count >= limit) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
      };
    }

    existing.count += 1;
    return { allowed: true };
  }

  get activeBucketCount(): number {
    return this.buckets.size;
  }
}

/**
 * Per-isolate `(installId, day, payloadDigest)` in-memory LRU cache.
 * Duplicate snapshots short-circuit at the edge with `202 { ok: true, deduped: true }`
 * and 0 D1 reads/writes.
 */
export class IsolateSnapshotDeduper {
  private readonly entries = new Map<string, true>();

  constructor(private readonly maxEntries: number = MAX_ISOLATE_DEDUP_ENTRIES) {}

  has(key: string): boolean {
    if (!this.entries.has(key)) return false;
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, true);
    return true;
  }

  record(key: string): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, true);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Global per-isolate minute D1 write fuse (`MAX_D1_BATCHES_PER_ISOLATE_MINUTE = 120`).
 * Protects Cloudflare D1 billing against distributed botnet floods even across thousands of IPs.
 */
export class IsolateMinuteWriteFuse {
  private windowStartMs = 0;
  private count = 0;

  constructor(
    private readonly maxBatchesPerMinute: number = MAX_D1_BATCHES_PER_ISOLATE_MINUTE,
  ) {}

  tryAcquire(nowMs: number): boolean {
    if (this.windowStartMs === 0 || nowMs - this.windowStartMs >= 60_000) {
      this.windowStartMs = nowMs;
      this.count = 1;
      return this.maxBatchesPerMinute >= 1;
    }
    if (this.count >= this.maxBatchesPerMinute) {
      return false;
    }
    this.count += 1;
    return true;
  }
}
