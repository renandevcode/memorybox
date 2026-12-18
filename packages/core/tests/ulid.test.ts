import { describe, expect, it } from 'vitest';
import {
  UlidSchema,
  createUlidGenerator,
  decodeUlidTime,
  generateUlid,
  isValidUlid,
} from '../src/index.js';

describe('ULID generator and validator', () => {
  it('generates valid 26-char Crockford Base32 ULIDs', () => {
    const id = generateUlid();
    expect(id).toHaveLength(26);
    expect(isValidUlid(id)).toBe(true);
    expect(UlidSchema.safeParse(id).success).toBe(true);
  });

  it('round-trips timestamp accurately via decodeUlidTime', () => {
    const fixedTime = Date.UTC(2026, 11, 18, 3, 0, 0, 123);
    const nextUlid = createUlidGenerator(() => fixedTime);
    const id = nextUlid();

    const decoded = decodeUlidTime(id);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.value).toBe(fixedTime);
    }
  });

  it('guarantees strict lexicographical monotonicity within the same millisecond', () => {
    const fixedTime = Date.UTC(2026, 11, 18, 3, 0, 0);
    const nextUlid = createUlidGenerator(() => fixedTime);

    const ids: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      ids.push(nextUlid());
    }

    for (let i = 1; i < ids.length; i += 1) {
      const prev = ids[i - 1];
      const curr = ids[i];
      expect(prev).toBeDefined();
      expect(curr).toBeDefined();
      if (prev !== undefined && curr !== undefined) {
        expect(curr > prev).toBe(true);
      }
    }
  });

  it('remains monotonic even if system clock steps backward', () => {
    let clock = Date.UTC(2026, 11, 18, 3, 0, 10);
    const nextUlid = createUlidGenerator(() => clock);

    const first = nextUlid();
    clock -= 5000;
    const second = nextUlid();

    expect(second > first).toBe(true);
    const firstTime = decodeUlidTime(first);
    const secondTime = decodeUlidTime(second);
    expect(firstTime.ok && secondTime.ok && firstTime.value === secondTime.value).toBe(true);
  });

  it('rejects malformed ULIDs and disallowed Crockford characters', () => {
    const invalidIds = [
      '',
      'short',
      '01JFA9X2K8M4P9Q3R7S5T1V2W3X', // 27 chars
      '81JFA9X2K8M4P9Q3R7S5T1V2W3', // leading char > 7 (overflows 48-bit time)
      '01jfa9x2k8m4p9q3r7s5t1v2w3', // lowercase
      '01IFA9X2K8M4P9Q3R7S5T1V2W3', // contains I
      '01LFA9X2K8M4P9Q3R7S5T1V2W3', // contains L
      '01OFA9X2K8M4P9Q3R7S5T1V2W3', // contains O
      '01UFA9X2K8M4P9Q3R7S5T1V2W3', // contains U
    ];

    for (const candidate of invalidIds) {
      expect(isValidUlid(candidate)).toBe(false);
      expect(UlidSchema.safeParse(candidate).success).toBe(false);
      const decoded = decodeUlidTime(candidate);
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) {
        expect(decoded.error.code).toBe('INVALID_ULID');
      }
    }
  });
});
