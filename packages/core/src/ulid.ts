import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { err, ok, UlidError, type Result } from './result.js';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BASE = 32;
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;
const MAX_TIME = 2 ** 48 - 1; // 281_474_976_710_655 (0xFFFFFFFFFFFF)

const CHAR_TO_VALUE: Readonly<Record<string, number>> = Object.fromEntries(
  Array.from(CROCKFORD_ALPHABET).map((char, index) => [char, index]),
);

export const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const UlidSchema = z.string().regex(ULID_REGEX, 'Invalid ULID format');

export type Ulid = z.infer<typeof UlidSchema>;

export function isValidUlid(value: string): value is Ulid {
  return ULID_REGEX.test(value);
}

function encodeTime(timestampMs: number): string {
  if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > MAX_TIME) {
    throw new UlidError('INVALID_ULID', `ULID timestamp out of bounds: ${String(timestampMs)}`, {
      timestampMs,
    });
  }

  let remaining = timestampMs;
  const chars = new Array<string>(TIME_LENGTH);

  for (let i = TIME_LENGTH - 1; i >= 0; i -= 1) {
    const mod = remaining % BASE;
    const ch = CROCKFORD_ALPHABET[mod];
    if (ch === undefined) {
      throw new UlidError('INVALID_ULID', 'Unexpected base32 encoding index');
    }
    chars[i] = ch;
    remaining = (remaining - mod) / BASE;
  }

  return chars.join('');
}

function generateRandomPart(): string {
  const bytes = randomBytes(RANDOM_LENGTH);
  const chars = new Array<string>(RANDOM_LENGTH);

  for (let i = 0; i < RANDOM_LENGTH; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new UlidError('INVALID_ULID', 'Failed to read random bytes for ULID');
    }
    // 256 is an exact multiple of 32, so masking the lower 5 bits has zero modulo bias.
    const ch = CROCKFORD_ALPHABET[byte & 31];
    if (ch === undefined) {
      throw new UlidError('INVALID_ULID', 'Unexpected base32 character lookup');
    }
    chars[i] = ch;
  }

  return chars.join('');
}

function incrementBase32(value: string): string | null {
  const chars = Array.from(value);

  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const currentChar = chars[i];
    if (currentChar === undefined) {
      return null;
    }
    const index = CHAR_TO_VALUE[currentChar];
    if (index === undefined) {
      return null;
    }
    if (index < BASE - 1) {
      const nextChar = CROCKFORD_ALPHABET[index + 1];
      if (nextChar === undefined) {
        return null;
      }
      chars[i] = nextChar;
      return chars.join('');
    }
    chars[i] = '0';
  }

  return null;
}

export function createUlidGenerator(nowFn: () => number = Date.now): () => Ulid {
  let lastTime = -1;
  let lastRandom = '';

  return (): Ulid => {
    const now = nowFn();
    if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
      throw new UlidError('INVALID_ULID', `ULID clock returned invalid timestamp: ${String(now)}`, {
        now,
      });
    }

    if (now <= lastTime) {
      const incremented = incrementBase32(lastRandom);
      if (incremented === null) {
        throw new UlidError(
          'ULID_OVERFLOW',
          'Monotonic ULID random component overflowed within the same millisecond',
          { timestampMs: lastTime },
        );
      }
      lastRandom = incremented;
      return encodeTime(lastTime) + lastRandom;
    }

    lastTime = now;
    lastRandom = generateRandomPart();
    return encodeTime(lastTime) + lastRandom;
  };
}

export const generateUlid: () => Ulid = createUlidGenerator();

export function decodeUlidTime(id: string): Result<number, UlidError> {
  if (!isValidUlid(id)) {
    return err(new UlidError('INVALID_ULID', `Invalid ULID: ${id}`, { id }));
  }

  let timestamp = 0;
  for (let i = 0; i < TIME_LENGTH; i += 1) {
    const char = id[i];
    const value = char !== undefined ? CHAR_TO_VALUE[char] : undefined;
    if (value === undefined) {
      return err(
        new UlidError('INVALID_ULID', `Invalid character in ULID timestamp: ${id}`, { id }),
      );
    }
    timestamp = timestamp * BASE + value;
  }

  return ok(timestamp);
}
