import { generateKeyPairSync } from 'node:crypto';
import { deriveLeasePublicKeyPem, parseEd25519PrivateKey } from '@memorybox/core';

function resolveTestLeasePrivateKeyPem(): string {
  const fromEnv = process.env['SYNC_HUB_LEASE_PRIVATE_KEY'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return parseEd25519PrivateKey(fromEnv).export({ type: 'pkcs8', format: 'pem' }).toString();
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

/** Test-only Ed25519 private key PEM. CI overrides it via SYNC_HUB_LEASE_PRIVATE_KEY. */
export const TEST_LEASE_PRIVATE_KEY_PEM = resolveTestLeasePrivateKeyPem();

/** Base64-encoded single-line form of TEST_LEASE_PRIVATE_KEY_PEM for env config tests. */
export const TEST_LEASE_PRIVATE_KEY_BASE64 = Buffer.from(
  TEST_LEASE_PRIVATE_KEY_PEM,
  'utf8',
).toString('base64');

/** Matching Ed25519 SPKI public key PEM for verifying leases in tests. */
export const TEST_LEASE_PUBLIC_KEY_PEM = deriveLeasePublicKeyPem(TEST_LEASE_PRIVATE_KEY_PEM);
