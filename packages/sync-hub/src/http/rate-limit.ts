export const DEFAULT_CAPTURE_RATE_LIMIT_MAX = 30;
export const DEFAULT_CAPTURE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_NOTIFY_RATE_LIMIT_MAX = 20;
export const DEFAULT_NOTIFY_RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_TRACKED_KEYS = 10_000;

export interface RateLimitConfig {
  readonly maxRequests: number;
  readonly windowMs: number;
}

export type RateLimitDecision =
  | { readonly allowed: true; readonly remaining: number }
  | { readonly allowed: false; readonly remaining: 0; readonly retryAfterSeconds: number };

/**
 * Deterministic in-memory sliding-window rate limiter keyed by principal/device.
 * Injectable clock (`nowMs`) keeps unit tests fast and flake-free.
 */
export class SlidingWindowRateLimiter {
  public readonly maxRequests: number;
  public readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  public constructor(config?: Partial<RateLimitConfig>) {
    const maxRequests = config?.maxRequests ?? DEFAULT_CAPTURE_RATE_LIMIT_MAX;
    const windowMs = config?.windowMs ?? DEFAULT_CAPTURE_RATE_LIMIT_WINDOW_MS;
    if (!Number.isInteger(maxRequests) || maxRequests < 1) {
      throw new RangeError('Rate limit maxRequests must be a positive integer.');
    }
    if (!Number.isInteger(windowMs) || windowMs < 1_000) {
      throw new RangeError('Rate limit windowMs must be an integer >= 1000ms.');
    }
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  public consume(key: string, nowMs: number): RateLimitDecision {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);
    const active = existing !== undefined ? existing.filter((ts) => ts > cutoff) : [];

    if (active.length >= this.maxRequests) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldest + this.windowMs - nowMs);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1_000)),
      };
    }

    active.push(nowMs);
    this.buckets.set(key, active);

    if (this.buckets.size > MAX_TRACKED_KEYS) {
      this.pruneExpired(cutoff);
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - active.length),
    };
  }

  private pruneExpired(cutoff: number): void {
    for (const [bucketKey, timestamps] of this.buckets.entries()) {
      const remaining = timestamps.filter((ts) => ts > cutoff);
      if (remaining.length === 0) {
        this.buckets.delete(bucketKey);
      } else {
        this.buckets.set(bucketKey, remaining);
      }
    }

    if (this.buckets.size > MAX_TRACKED_KEYS) {
      const overflow = this.buckets.size - MAX_TRACKED_KEYS;
      let removed = 0;
      for (const bucketKey of this.buckets.keys()) {
        this.buckets.delete(bucketKey);
        removed += 1;
        if (removed >= overflow) {
          break;
        }
      }
    }
  }
}
