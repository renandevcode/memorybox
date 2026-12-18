import {
  KeyObject,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonStringify } from '../hash.js';
import { IsoUtcDatetimeSchema } from '../schemas/provenance.js';

export const LEASE_TTL_DAYS = 7;
export const LEASE_TTL_MS = LEASE_TTL_DAYS * 24 * 60 * 60 * 1000;
export const LEASE_SIGNING_DOMAIN = 'memorybox-lease-v1';

const ED25519_SIGNATURE_BYTES = 64;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

const LeaseIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0'), {
    message: 'identifier must be trimmed and free of NUL bytes',
  });

const LeasePayloadObjectSchema = z
  .object({
    tenant_id: LeaseIdentifierSchema,
    user_id: LeaseIdentifierSchema,
    device_id: LeaseIdentifierSchema,
    acl_version: z.number().int().min(1),
    issued_at: IsoUtcDatetimeSchema,
    expires_at: IsoUtcDatetimeSchema,
  })
  .strict();

function refineLeaseDates(
  lease: { issued_at: string; expires_at: string },
  ctx: z.RefinementCtx,
): void {
  if (Date.parse(lease.expires_at) <= Date.parse(lease.issued_at)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['expires_at'],
      message: 'expires_at must be strictly after issued_at',
    });
  }
}

export const LeasePayloadSchema = LeasePayloadObjectSchema.superRefine(refineLeaseDates);
export type LeasePayload = z.infer<typeof LeasePayloadSchema>;

export const SignedLeaseSchema = LeasePayloadObjectSchema.extend({
  signature: z
    .string()
    .min(1)
    .max(256)
    .regex(BASE64URL_REGEX, 'signature must be base64url encoded'),
})
  .strict()
  .superRefine(refineLeaseDates);
export type SignedLease = z.infer<typeof SignedLeaseSchema>;

export interface CreateLeasePayloadInput {
  readonly tenant_id: string;
  readonly user_id: string;
  readonly device_id: string;
  readonly acl_version: number;
  readonly issued_at?: Date;
  readonly ttlMs?: number;
}

function normalizePemInput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('Ed25519 key material must not be empty');
  }

  if (trimmed.includes('-----BEGIN ')) {
    return trimmed.replace(/\\n/g, '\n');
  }

  // Support base64-encoded PEM for single-line environment variables
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (decoded.includes('-----BEGIN ')) {
    return decoded;
  }

  throw new Error('Ed25519 key must be provided as PEM or base64-encoded PEM');
}

/**
 * Parses and validates an Ed25519 private key without ever echoing raw key material in errors.
 */
export function parseEd25519PrivateKey(input: string | KeyObject): KeyObject {
  let key: KeyObject;
  if (input instanceof KeyObject) {
    key = input;
  } else {
    const pem = normalizePemInput(input);
    try {
      key = createPrivateKey({ key: pem, format: 'pem' });
    } catch {
      throw new Error('Invalid Ed25519 private key PEM');
    }
  }

  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Lease signing key must be an Ed25519 private key');
  }
  return key;
}

/**
 * Parses and validates an Ed25519 public key without ever echoing raw key material in errors.
 */
export function parseEd25519PublicKey(input: string | KeyObject): KeyObject {
  let key: KeyObject;
  if (input instanceof KeyObject) {
    key = input;
  } else {
    const pem = normalizePemInput(input);
    try {
      key = createPublicKey({ key: pem, format: 'pem' });
    } catch {
      throw new Error('Invalid Ed25519 public key PEM');
    }
  }

  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Lease verification key must be an Ed25519 public key');
  }
  return key;
}

export function deriveLeasePublicKeyPem(privateKey: string | KeyObject): string {
  const key = parseEd25519PrivateKey(privateKey);
  return createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
}

export function createLeasePayload(input: CreateLeasePayloadInput): LeasePayload {
  const ttlMs = input.ttlMs ?? LEASE_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError('Lease TTL must be a positive number of milliseconds');
  }

  const issuedAt = input.issued_at ?? new Date();
  const expiresAt = new Date(issuedAt.getTime() + ttlMs);

  return LeasePayloadSchema.parse({
    tenant_id: input.tenant_id,
    user_id: input.user_id,
    device_id: input.device_id,
    acl_version: input.acl_version,
    issued_at: issuedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
  });
}

/**
 * Produces the canonical domain-separated byte sequence signed by Ed25519.
 * Shared between Sync Hub (signer) and Daemon (offline verifier in Tarefa 3.4).
 */
export function canonicalizeLeasePayload(payload: LeasePayload): Buffer {
  const parsed = LeasePayloadSchema.parse(payload);
  const canonicalJson = canonicalJsonStringify({
    tenant_id: parsed.tenant_id,
    user_id: parsed.user_id,
    device_id: parsed.device_id,
    acl_version: parsed.acl_version,
    issued_at: parsed.issued_at,
    expires_at: parsed.expires_at,
  });
  return Buffer.from(`${LEASE_SIGNING_DOMAIN}\n${canonicalJson}`, 'utf8');
}

export function signLease(payload: LeasePayload, privateKey: string | KeyObject): SignedLease {
  const key = parseEd25519PrivateKey(privateKey);
  const parsed = LeasePayloadSchema.parse(payload);
  const message = canonicalizeLeasePayload(parsed);
  const signature = cryptoSign(null, message, key).toString('base64url');
  return {
    ...parsed,
    signature,
  };
}

/**
 * Verifies an Ed25519-signed lease payload. Returns `false` on any schema,
 * encoding, or cryptographic mismatch; throws only if `publicKey` itself is misconfigured.
 */
export function verifyLeaseSignature(signedLease: unknown, publicKey: string | KeyObject): boolean {
  const key = parseEd25519PublicKey(publicKey);
  const parsed = SignedLeaseSchema.safeParse(signedLease);
  if (!parsed.success) {
    return false;
  }

  const sigBytes = Buffer.from(parsed.data.signature, 'base64url');
  if (sigBytes.length !== ED25519_SIGNATURE_BYTES) {
    return false;
  }

  const { signature: _sig, ...payload } = parsed.data;
  const message = canonicalizeLeasePayload(payload);
  return cryptoVerify(null, message, key, sigBytes);
}
