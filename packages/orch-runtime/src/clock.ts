import * as fs from 'node:fs';

export interface ClockSample {
  /** Monotonic nanoseconds (pauses during host suspend on Linux). */
  readonly monotonicMs: number;
  /** Boottime milliseconds (includes host suspend time on Linux via `/proc/uptime`). */
  readonly boottimeMs: number;
  /** Whether `/proc/uptime` was available to measure true CLOCK_BOOTTIME. */
  readonly hasLinuxBoottime: boolean;
}

export interface ClockDelta {
  readonly wallElapsedMs: number;
  readonly monotonicElapsedMs: number;
  readonly suspendedMs: number;
  readonly suspendDetected: boolean;
}

const SUSPEND_DETECTION_THRESHOLD_MS = 2_000;

/**
 * Reads both `CLOCK_MONOTONIC` (`process.hrtime.bigint()`) and Linux `CLOCK_BOOTTIME`
 * (`/proc/uptime`, which advances across system suspend/resume).
 */
export function readClockSample(): ClockSample {
  const monotonicMs = Number(process.hrtime.bigint()) / 1_000_000;

  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync('/proc/uptime', 'utf8').trim();
      const firstField = raw.split(/\s+/)[0];
      const uptimeSeconds = firstField !== undefined ? Number.parseFloat(firstField) : Number.NaN;
      if (Number.isFinite(uptimeSeconds)) {
        return {
          monotonicMs,
          boottimeMs: uptimeSeconds * 1_000,
          hasLinuxBoottime: true,
        };
      }
    } catch {
      // Fallback below when /proc/uptime is unavailable
    }
  }

  return {
    monotonicMs,
    boottimeMs: Date.now(),
    hasLinuxBoottime: false,
  };
}

/**
 * Compares two `ClockSample`s to measure true wall elapsed time and detect host sleep/suspend
 * (ORCHESTRATOR_SPEC §5).
 */
export function computeClockDelta(start: ClockSample, end: ClockSample): ClockDelta {
  const monotonicElapsedMs = Math.max(0, end.monotonicMs - start.monotonicMs);
  const boottimeElapsedMs = Math.max(0, end.boottimeMs - start.boottimeMs);
  const suspendedMs = Math.max(0, boottimeElapsedMs - monotonicElapsedMs);
  const suspendDetected = suspendedMs >= SUSPEND_DETECTION_THRESHOLD_MS;

  return {
    wallElapsedMs: Math.max(boottimeElapsedMs, monotonicElapsedMs),
    monotonicElapsedMs,
    suspendedMs,
    suspendDetected,
  };
}
