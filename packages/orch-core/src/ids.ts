import { randomBytes } from 'node:crypto';
import type { Ulid } from '@memorybox/contracts';

const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTimestampMs = 0;
const lastRandomChars = new Array<number>(16).fill(0);

function encodeTime(timestampMs: number): string {
  let remaining = Math.max(0, Math.floor(timestampMs));
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    const mod = remaining % 32;
    chars[i] = CROCKFORD_BASE32[mod] ?? '0';
    remaining = Math.floor(remaining / 32);
  }
  return chars.join('');
}

function fillFreshRandom(): void {
  const bytes = randomBytes(16);
  for (let i = 0; i < 16; i += 1) {
    lastRandomChars[i] = (bytes[i] ?? 0) & 31;
  }
}

function incrementRandom(): boolean {
  for (let i = 15; i >= 0; i -= 1) {
    const current = lastRandomChars[i] ?? 0;
    if (current < 31) {
      lastRandomChars[i] = current + 1;
      return true;
    }
    lastRandomChars[i] = 0;
  }
  return false;
}

/**
 * Generates a monotonic ULID conforming to `@memorybox/contracts` `ULID_REGEX`.
 */
export function generateUlid(nowMs: number = Date.now()): Ulid {
  const ts = Math.max(0, Math.floor(nowMs));
  if (ts > lastTimestampMs) {
    lastTimestampMs = ts;
    fillFreshRandom();
  } else {
    if (!incrementRandom()) {
      lastTimestampMs += 1;
      fillFreshRandom();
    }
  }

  const timePart = encodeTime(lastTimestampMs);
  let randPart = '';
  for (let i = 0; i < 16; i += 1) {
    randPart += CROCKFORD_BASE32[lastRandomChars[i] ?? 0] ?? '0';
  }
  return `${timePart}${randPart}`;
}

export type OrchestratorEntityPrefix =
  'run' | 'att' | 'exec' | 'gate' | 'rev' | 'dec' | 'int' | 'chl' | 'exp' | 'out' | 'shd';

export function generateEntityId(prefix: OrchestratorEntityPrefix, nowMs?: number): string {
  return `${prefix}_${generateUlid(nowMs)}`;
}
