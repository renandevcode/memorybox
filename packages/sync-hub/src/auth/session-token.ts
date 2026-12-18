import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { SyncHubConfigError } from '../errors.js';

/** Maximum lifetime of a Sync Hub session token (15 minutes). */
export const SESSION_TOKEN_TTL_SECONDS = 15 * 60;
/** Minimum HMAC secret length in bytes. */
export const MIN_SESSION_SECRET_BYTES = 32;
/** Tolerated clock skew for `iat` in the future. */
const MAX_CLOCK_SKEW_SECONDS = 60;
/** Hard upper bound on a bearer token length, to avoid wasting CPU on junk input. */
export const MAX_SESSION_TOKEN_LENGTH = 4096;

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

const IdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0'), {
    message: 'identifier must be trimmed and free of NUL bytes',
  });

const HeaderSchema = z
  .object({
    alg: z.literal('HS256'),
    typ: z.literal('JWT').optional(),
  })
  .strict();

export const SessionClaimsSchema = z
  .object({
    sub: IdentifierSchema,
    tid: IdentifierSchema,
    did: IdentifierSchema,
    acl_v: z.number().int().min(1),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict();

/** Verified claims of a Sync Hub session token. */
export type SessionClaims = z.infer<typeof SessionClaimsSchema>;

export interface SessionTokenSubject {
  /** principal_id */
  readonly sub: string;
  /** tenant_id */
  readonly tid: string;
  /** device_id */
  readonly did: string;
  /** tenants.acl_version known when the token was issued */
  readonly acl_v: number;
}

export interface SignSessionTokenOptions {
  readonly now?: Date;
  readonly ttlSeconds?: number;
}

export type VerifySessionTokenResult =
  | { readonly ok: true; readonly claims: SessionClaims }
  | { readonly ok: false; readonly code: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' };

/** Normalized HMAC key; rejects short secrets so a weak key can never sign tokens. */
export function toSessionSecretKey(secret: string | Buffer): Buffer {
  const key = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret);
  if (key.length < MIN_SESSION_SECRET_BYTES) {
    throw new SyncHubConfigError(
      `Session secret must be at least ${MIN_SESSION_SECRET_BYTES} bytes long.`,
      [`SYNC_HUB_SESSION_SECRET: must be at least ${MIN_SESSION_SECRET_BYTES} bytes`],
    );
  }
  return key;
}

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function hmac(key: Buffer, signingInput: string): Buffer {
  return createHmac('sha256', key).update(signingInput, 'utf8').digest();
}

function decodeJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function signSessionToken(
  subject: SessionTokenSubject,
  secret: string | Buffer,
  options: SignSessionTokenOptions = {},
): string {
  const key = toSessionSecretKey(secret);
  const ttl = options.ttlSeconds ?? SESSION_TOKEN_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl <= 0 || ttl > SESSION_TOKEN_TTL_SECONDS) {
    throw new RangeError(`ttlSeconds must be an integer in (0, ${SESSION_TOKEN_TTL_SECONDS}].`);
  }
  const iat = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const claims = SessionClaimsSchema.parse({
    sub: subject.sub,
    tid: subject.tid,
    did: subject.did,
    acl_v: subject.acl_v,
    iat,
    exp: iat + ttl,
  });

  const signingInput = `${encodeSegment({ alg: 'HS256', typ: 'JWT' })}.${encodeSegment(claims)}`;
  return `${signingInput}.${hmac(key, signingInput).toString('base64url')}`;
}

/**
 * Verifies a compact HS256 JWT. The algorithm is pinned (no `alg: none`, no
 * algorithm switching) and the signature is compared in constant time with
 * `crypto.timingSafeEqual` before any claim is trusted.
 */
export function verifySessionToken(
  token: string,
  secret: string | Buffer,
  now: Date = new Date(),
): VerifySessionTokenResult {
  // Validate the key first: a misconfigured (weak) secret must fail loudly, always.
  const key = toSessionSecretKey(secret);
  const invalid = { ok: false, code: 'TOKEN_INVALID' } as const;
  if (token.length === 0 || token.length > MAX_SESSION_TOKEN_LENGTH) {
    return invalid;
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return invalid;
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
  if (
    !BASE64URL_SEGMENT.test(headerSegment) ||
    !BASE64URL_SEGMENT.test(payloadSegment) ||
    !BASE64URL_SEGMENT.test(signatureSegment)
  ) {
    return invalid;
  }

  const header = HeaderSchema.safeParse(decodeJsonSegment(headerSegment));
  if (!header.success) {
    return invalid;
  }

  const expected = hmac(key, `${headerSegment}.${payloadSegment}`);
  const provided = Buffer.from(signatureSegment, 'base64url');
  // Length check first: timingSafeEqual throws on unequal lengths. The expected
  // length (32 bytes) is public, so this branch leaks nothing secret.
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return invalid;
  }

  const claims = SessionClaimsSchema.safeParse(decodeJsonSegment(payloadSegment));
  if (!claims.success) {
    return invalid;
  }

  const { iat, exp } = claims.data;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  if (exp <= iat || exp - iat > SESSION_TOKEN_TTL_SECONDS) {
    return invalid;
  }
  if (iat > nowSeconds + MAX_CLOCK_SKEW_SECONDS) {
    return invalid;
  }
  if (nowSeconds >= exp) {
    return { ok: false, code: 'TOKEN_EXPIRED' };
  }

  return { ok: true, claims: claims.data };
}
