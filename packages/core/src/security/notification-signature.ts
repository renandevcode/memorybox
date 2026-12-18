import { type KeyObject, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonStringify } from '../hash.js';
import { IsoUtcDatetimeSchema } from '../schemas/provenance.js';
import { UlidSchema } from '../ulid.js';
import { parseEd25519PrivateKey, parseEd25519PublicKey } from './lease.js';
import { TEAM_NOTIFY_MAX_SUMMARY_LENGTH } from './notify-sanitizer.js';

export const NOTIFY_SIGNING_DOMAIN = 'memorybox-notify-v1';

const ED25519_SIGNATURE_BYTES = 64;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;

const NotifyIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value.trim() === value && !value.includes('\0'), {
    message: 'identifier must be trimmed and free of NUL bytes',
  });

export const NotificationSignaturePayloadSchema = z
  .object({
    id: UlidSchema,
    tenant_id: NotifyIdentifierSchema,
    project_id: NotifyIdentifierSchema.nullable(),
    from_principal_id: NotifyIdentifierSchema,
    to_principal_id: NotifyIdentifierSchema,
    summary: z.string().min(1).max(TEAM_NOTIFY_MAX_SUMMARY_LENGTH),
    ref_memory_id: UlidSchema.nullable(),
    urgent: z.boolean(),
    created_at: IsoUtcDatetimeSchema,
    expires_at: IsoUtcDatetimeSchema,
  })
  .strict();

export type NotificationSignaturePayload = z.infer<typeof NotificationSignaturePayloadSchema>;

/**
 * Produces the canonical domain-separated byte sequence signed by Ed25519
 * (`memorybox-notify-v1`), strictly isolated from `memorybox-lease-v1`.
 */
export function canonicalizeNotificationPayload(payload: NotificationSignaturePayload): Buffer {
  const parsed = NotificationSignaturePayloadSchema.parse(payload);
  const canonicalJson = canonicalJsonStringify({
    id: parsed.id,
    tenant_id: parsed.tenant_id,
    project_id: parsed.project_id,
    from_principal_id: parsed.from_principal_id,
    to_principal_id: parsed.to_principal_id,
    summary: parsed.summary,
    ref_memory_id: parsed.ref_memory_id,
    urgent: parsed.urgent,
    created_at: parsed.created_at,
    expires_at: parsed.expires_at,
  });
  return Buffer.from(`${NOTIFY_SIGNING_DOMAIN}\n${canonicalJson}`, 'utf8');
}

/**
 * Signs a canonical notification payload using the Sync Hub's Ed25519 private key
 * to attest sender provenance (`from_principal_id` bound from authenticated JWT).
 */
export function signNotification(
  payload: NotificationSignaturePayload,
  privateKey: string | KeyObject,
): string {
  const key = parseEd25519PrivateKey(privateKey);
  const parsed = NotificationSignaturePayloadSchema.parse(payload);
  const message = canonicalizeNotificationPayload(parsed);
  return cryptoSign(null, message, key).toString('base64url');
}

/**
 * Verifies an Ed25519 sender provenance signature on a notification offline.
 * Returns `false` on any schema, encoding, domain, or cryptographic mismatch;
 * throws only if `publicKey` itself is misconfigured.
 */
export function verifyNotificationSignature(
  payload: unknown,
  signature: unknown,
  publicKey: string | KeyObject,
): boolean {
  const key = parseEd25519PublicKey(publicKey);
  if (typeof signature !== 'string' || signature.length === 0 || signature.length > 256) {
    return false;
  }
  if (!BASE64URL_REGEX.test(signature)) {
    return false;
  }

  const sigBytes = Buffer.from(signature, 'base64url');
  if (sigBytes.length !== ED25519_SIGNATURE_BYTES) {
    return false;
  }

  const parsed = NotificationSignaturePayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return false;
  }

  const message = canonicalizeNotificationPayload(parsed.data);
  return cryptoVerify(null, message, key, sigBytes);
}
