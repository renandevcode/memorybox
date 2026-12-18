import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_CONFIG_VERSION,
  TELEMETRY_DEFAULT_MAX_EVENTS,
  TELEMETRY_DEFAULT_RETENTION_DAYS,
  TelemetryConfigSchema,
  TelemetryErrorCodeSchema,
  computePercentile,
  roundMetric,
  sanitizeTelemetryErrorCode,
} from '../src/index.js';

describe('Telemetry core schemas and helpers', () => {
  it('applies strict opt-in defaults on TelemetryConfigSchema', () => {
    const parsed = TelemetryConfigSchema.parse({});
    expect(parsed).toEqual({
      version: TELEMETRY_CONFIG_VERSION,
      enabled: false,
      updated_at: null,
      retention_days: TELEMETRY_DEFAULT_RETENTION_DAYS,
      max_events: TELEMETRY_DEFAULT_MAX_EVENTS,
    });

    // Strict mode rejects unknown keys
    const extra = TelemetryConfigSchema.safeParse({
      enabled: true,
      endpoint: 'https://evil.example',
    });
    expect(extra.success).toBe(false);
  });

  it('sanitizes error codes strictly to UPPER_SNAKE_CASE preventing free-text leaks', () => {
    expect(TelemetryErrorCodeSchema.safeParse('SECRET_DETECTED').success).toBe(true);
    expect(TelemetryErrorCodeSchema.safeParse('HTTP_403').success).toBe(true);
    expect(TelemetryErrorCodeSchema.safeParse('Failed reading /home/user/secret.txt').success).toBe(
      false,
    );

    expect(sanitizeTelemetryErrorCode('LEASE_BLOCKED')).toBe('LEASE_BLOCKED');
    expect(sanitizeTelemetryErrorCode('  FORBIDDEN  ')).toBe('FORBIDDEN');
    expect(sanitizeTelemetryErrorCode('bad message with /path/to/key')).toBe('UNKNOWN_ERROR');
    expect(sanitizeTelemetryErrorCode(null)).toBeNull();
    expect(sanitizeTelemetryErrorCode(undefined)).toBeNull();
  });

  it('computes deterministic nearest-rank percentiles and rounds metrics safely', () => {
    expect(computePercentile([], 50)).toBe(0);
    expect(computePercentile([42], 50)).toBe(42);
    expect(computePercentile([42], 95)).toBe(42);

    const twenty = Array.from({ length: 20 }, (_, i) => (i + 1) * 10); // 10, 20, ..., 200
    expect(computePercentile(twenty, 50)).toBe(100);
    expect(computePercentile(twenty, 95)).toBe(190);
    expect(computePercentile(twenty, 100)).toBe(200);
    expect(computePercentile(twenty, 0)).toBe(10);

    expect(roundMetric(1.23456, 2)).toBe(1.23);
    expect(roundMetric(Number.NaN, 2)).toBe(0);
    expect(roundMetric(Number.POSITIVE_INFINITY, 2)).toBe(0);
  });
});
