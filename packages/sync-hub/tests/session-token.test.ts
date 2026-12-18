import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SESSION_TOKEN_TTL_SECONDS,
  SyncHubConfigError,
  signSessionToken,
  verifySessionToken,
} from '../src/index.js';

const SECRET = 'unit-test-session-secret-0123456789abcdef';
const OTHER_SECRET = 'another-session-secret-0123456789abcdef!!';
const NOW = new Date('2026-12-18T12:00:00.000Z');
const SUBJECT = { sub: 'usr_alice', tid: 'ten_a', did: 'dev_laptop', acl_v: 3 } as const;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function forge(header: unknown, payload: unknown, secret: string): string {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}

describe('session token (HS256)', () => {
  it('round-trips claims and sets a 15 minute expiry', () => {
    const token = signSessionToken(SUBJECT, SECRET, { now: NOW });
    const result = verifySessionToken(token, SECRET, NOW);
    expect(result).toEqual({
      ok: true,
      claims: {
        ...SUBJECT,
        iat: NOW.getTime() / 1000,
        exp: NOW.getTime() / 1000 + SESSION_TOKEN_TTL_SECONDS,
      },
    });
  });

  it('returns TOKEN_EXPIRED at and after exp, but accepts one second before', () => {
    const token = signSessionToken(SUBJECT, SECRET, { now: NOW });
    const exp = NOW.getTime() + SESSION_TOKEN_TTL_SECONDS * 1000;
    expect(verifySessionToken(token, SECRET, new Date(exp - 1000)).ok).toBe(true);
    expect(verifySessionToken(token, SECRET, new Date(exp))).toEqual({
      ok: false,
      code: 'TOKEN_EXPIRED',
    });
  });

  it('rejects a token signed with another secret', () => {
    const token = signSessionToken(SUBJECT, OTHER_SECRET, { now: NOW });
    expect(verifySessionToken(token, SECRET, NOW)).toEqual({ ok: false, code: 'TOKEN_INVALID' });
  });

  it('rejects a tampered payload (tenant switched) keeping the original signature', () => {
    const token = signSessionToken(SUBJECT, SECRET, { now: NOW });
    const [header, , signature] = token.split('.') as [string, string, string];
    const iat = NOW.getTime() / 1000;
    const tampered = `${header}.${b64({ ...SUBJECT, tid: 'ten_b', iat, exp: iat + 900 })}.${signature}`;
    expect(verifySessionToken(tampered, SECRET, NOW)).toEqual({
      ok: false,
      code: 'TOKEN_INVALID',
    });
  });

  it('rejects alg "none", alg switching and truncated signatures', () => {
    const iat = NOW.getTime() / 1000;
    const payload = { ...SUBJECT, iat, exp: iat + 900 };
    const unsigned = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
    expect(verifySessionToken(unsigned, SECRET, NOW).ok).toBe(false);
    expect(verifySessionToken(forge({ alg: 'HS512' }, payload, SECRET), SECRET, NOW).ok).toBe(
      false,
    );

    const valid = signSessionToken(SUBJECT, SECRET, { now: NOW });
    expect(verifySessionToken(valid.slice(0, -4), SECRET, NOW).ok).toBe(false);
    expect(verifySessionToken(`${valid}.extra`, SECRET, NOW).ok).toBe(false);
    expect(verifySessionToken('', SECRET, NOW).ok).toBe(false);
    expect(verifySessionToken('a'.repeat(5000), SECRET, NOW).ok).toBe(false);
  });

  it('rejects correctly signed tokens whose claims are malformed or over-long', () => {
    const iat = NOW.getTime() / 1000;
    const header = { alg: 'HS256', typ: 'JWT' };
    const cases: unknown[] = [
      { ...SUBJECT, iat, exp: iat + SESSION_TOKEN_TTL_SECONDS + 1 }, // lifetime > 15 min
      { ...SUBJECT, iat, exp: iat }, // exp <= iat
      { ...SUBJECT, iat: iat + 3600, exp: iat + 3900 }, // issued in the future
      { ...SUBJECT, tid: '', iat, exp: iat + 60 }, // empty tenant
      { ...SUBJECT, acl_v: 0, iat, exp: iat + 60 }, // invalid acl version
      { ...SUBJECT, role: 'owner', iat, exp: iat + 60 }, // unknown claim smuggled in
      { sub: 'usr_alice', tid: 'ten_a', iat, exp: iat + 60 }, // missing did/acl_v
    ];
    for (const payload of cases) {
      expect(verifySessionToken(forge(header, payload, SECRET), SECRET, NOW)).toEqual({
        ok: false,
        code: 'TOKEN_INVALID',
      });
    }
  });

  it('refuses secrets shorter than 32 bytes and TTLs above 15 minutes', () => {
    expect(() => signSessionToken(SUBJECT, 'short', { now: NOW })).toThrow(SyncHubConfigError);
    expect(() => verifySessionToken('a.b.c', 'short', NOW)).toThrow(SyncHubConfigError);
    expect(() =>
      signSessionToken(SUBJECT, SECRET, { now: NOW, ttlSeconds: SESSION_TOKEN_TTL_SECONDS + 1 }),
    ).toThrow(RangeError);
  });
});
