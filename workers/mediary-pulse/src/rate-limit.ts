import { formatUtcDay } from "./schema.js";

export const PULSE_IP_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 60 minutes
export const PULSE_IP_RATE_LIMIT_MAX = 6; // max 6 POSTs per 60 minutes per IP
export const MAX_RATE_BUCKETS = 5_000;

export const MAX_ISOLATE_DEDUP_ENTRIES = 5_000;
export const MAX_D1_BATCHES_PER_ISOLATE_MINUTE = 30;
export const MAX_D1_BATCHES_PER_ISOLATE_DAY = 3_000;
export const DAILY_CAP_SENTINEL_DIGEST = "__CAPPED__";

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
 * Per-isolate `(installId, day) -> latestAcceptedPayloadDigest` in-memory LRU cache.
 * - Stores ONLY the most recent accepted digest (or `DAILY_CAP_SENTINEL_DIGEST`) per `(installId, day)`,
 *   so same-day `A -> B -> A` state rollbacks overwrite `B` back to `A` instead of matching a stale `A`,
 *   while consecutive identical `A -> A` retries short-circuit at the edge with 0 D1 reads/writes.
 */
export class IsolateSnapshotDeduper {
  private readonly entries = new Map<string, string>();

  constructor(private readonly maxEntries: number = MAX_ISOLATE_DEDUP_ENTRIES) {}

  get(installDayKey: string): string | undefined {
    const existing = this.entries.get(installDayKey);
    if (existing === undefined) return undefined;
    // Refresh LRU order.
    this.entries.delete(installDayKey);
    this.entries.set(installDayKey, existing);
    return existing;
  }

  record(installDayKey: string, digestOrSentinel: string): void {
    if (this.entries.has(installDayKey)) {
      this.entries.delete(installDayKey);
    } else if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(installDayKey, digestOrSentinel);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Multi-tier per-isolate D1 write fuse (`30` batches/minute AND `3,000` batches/UTC day per isolate).
 *
 * Design rationale: keeping this fuse strictly in isolate RAM avoids cross-isolate D1 or
 * Durable Object shared-counter reads/writes that would themselves amplify Cloudflare billing
 * during a distributed flood. Combined with per-IP rate limiting, per-(installId, day) digest
 * dedup, and the `PULSE_INGEST_DISABLED="1"` emergency kill switch, it bounds edge D1 write rate.
 */
export class IsolateMinuteWriteFuse {
  private minuteWindowStartMs = 0;
  private minuteCount = 0;
  private utcDay = "";
  private dayCount = 0;

  constructor(
    private readonly maxBatchesPerMinute: number = MAX_D1_BATCHES_PER_ISOLATE_MINUTE,
    private readonly maxBatchesPerDay: number = MAX_D1_BATCHES_PER_ISOLATE_DAY,
  ) {}

  tryAcquire(nowMs: number): boolean {
    if (this.maxBatchesPerMinute < 1 || this.maxBatchesPerDay < 1) {
      return false;
    }

    const currentDay = formatUtcDay(new Date(nowMs));
    const nextDayCount = this.utcDay === currentDay ? this.dayCount + 1 : 1;
    if (nextDayCount > this.maxBatchesPerDay) {
      if (this.utcDay !== currentDay) {
        this.utcDay = currentDay;
        this.dayCount = 0;
      }
      return false;
    }

    const minuteExpired =
      this.minuteWindowStartMs === 0 || nowMs - this.minuteWindowStartMs >= 60_000;
    const nextMinuteCount = minuteExpired ? 1 : this.minuteCount + 1;
    if (nextMinuteCount > this.maxBatchesPerMinute) {
      return false;
    }

    if (this.utcDay !== currentDay) {
      this.utcDay = currentDay;
    }
    this.dayCount = nextDayCount;

    if (minuteExpired) {
      this.minuteWindowStartMs = nowMs;
    }
    this.minuteCount = nextMinuteCount;
    return true;
  }
}
