import { generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { LEASE_TTL_MS, createLeasePayload, signLease, type SignedLease } from '@memorybox/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LeaseGuard,
  LocalStorage,
  summarizeLeaseState,
  type LeaseStateRecord,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateTestEd25519Keypair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

function toLeaseRecord(
  signed: SignedLease,
  overrides: Partial<LeaseStateRecord> = {},
): LeaseStateRecord {
  return {
    tenant_id: signed.tenant_id,
    user_id: signed.user_id,
    device_id: signed.device_id,
    acl_version: signed.acl_version,
    sync_cursor: overrides.sync_cursor ?? 10,
    lease_issued_at: signed.issued_at,
    lease_expires_at: signed.expires_at,
    last_seen_utc: overrides.last_seen_utc ?? signed.issued_at,
    lease_signature: overrides.lease_signature ?? signed.signature,
    revoked: overrides.revoked ?? 0,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('LeaseGuard (Ed25519 + 7-day TTL + anti-clock-rollback)', () => {
  it('allows a valid Ed25519 lease and monotonically advances last_seen_utc', async () => {
    const dir = await makeTempDir('mb-lease-guard-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const { privatePem, publicPem } = generateTestEd25519Keypair();
      const issuedAt = new Date('2026-12-18T10:00:00.000Z');
      const signed = signLease(
        createLeasePayload({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 2,
          issued_at: issuedAt,
        }),
        privatePem,
      );

      expect(storage.upsertLeaseState(toLeaseRecord(signed)).ok).toBe(true);

      let currentNow = new Date('2026-12-18T12:00:00.000Z');
      const guard = new LeaseGuard({
        repository: storage,
        hubPublicKey: publicPem,
        now: () => currentNow,
      });

      const decision1 = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(decision1.allowed).toBe(true);
      if (decision1.allowed) {
        expect(decision1.state.last_seen_utc).toBe('2026-12-18T12:00:00.000Z');
        expect(decision1.remainingMs).toBe(LEASE_TTL_MS - 2 * 60 * 60 * 1000);
      }

      // Persisted watermark moved forward to 12:00Z
      const persisted1 = storage.getLeaseState('ten_acme');
      expect(persisted1.ok && persisted1.value?.last_seen_utc).toBe('2026-12-18T12:00:00.000Z');

      // Small clock drift of -2 minutes is tolerated WITHOUT regressing last_seen_utc!
      currentNow = new Date('2026-12-18T11:58:00.000Z');
      const decision2 = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(decision2.allowed).toBe(true);
      const persisted2 = storage.getLeaseState('ten_acme');
      expect(persisted2.ok && persisted2.value?.last_seen_utc).toBe('2026-12-18T12:00:00.000Z');

      // Clock rollback of -6 minutes (> 5 min tolerance) MUST block with clock_rollback!
      currentNow = new Date('2026-12-18T11:54:00.000Z');
      const decision3 = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(decision3.allowed).toBe(false);
      if (!decision3.allowed) {
        expect(decision3.reason).toBe('clock_rollback');
        expect(decision3.message).toContain('mb sync');
      }
    } finally {
      storage.close();
    }
  });

  it('blocks tampered signatures, wrong keys, revoked=1, and expired leases (> 7 days)', async () => {
    const dir = await makeTempDir('mb-lease-failures-');
    const storageRes = LocalStorage.open({
      vaultDir: path.join(dir, 'personal'),
      dbPath: path.join(dir, 'index.sqlite'),
    });
    expect(storageRes.ok).toBe(true);
    if (!storageRes.ok) return;
    const storage = storageRes.value;

    try {
      const hubKeys = generateTestEd25519Keypair();
      const rogueKeys = generateTestEd25519Keypair();
      const issuedAt = new Date('2026-12-18T10:00:00.000Z');

      const signed = signLease(
        createLeasePayload({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 1,
          issued_at: issuedAt,
        }),
        hubKeys.privatePem,
      );

      // 1. Tampered signature -> lease_invalid
      const tamperedSig = `${signed.signature.slice(0, -2)}${signed.signature.endsWith('AA') ? 'BB' : 'AA'}`;
      storage.upsertLeaseState(toLeaseRecord(signed, { lease_signature: tamperedSig }));
      const guard = new LeaseGuard({
        repository: storage,
        hubPublicKey: hubKeys.publicPem,
        now: () => new Date('2026-12-19T10:00:00.000Z'),
      });
      const dTampered = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(dTampered.allowed).toBe(false);
      if (!dTampered.allowed) expect(dTampered.reason).toBe('lease_invalid');

      // 2. Signed by rogue key -> lease_invalid
      const rogueSigned = signLease(
        createLeasePayload({
          tenant_id: 'ten_acme',
          user_id: 'usr_alice',
          device_id: 'dev_01',
          acl_version: 1,
          issued_at: issuedAt,
        }),
        rogueKeys.privatePem,
      );
      storage.upsertLeaseState(toLeaseRecord(rogueSigned));
      const dRogue = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(dRogue.allowed).toBe(false);
      if (!dRogue.allowed) expect(dRogue.reason).toBe('lease_invalid');

      // 3. Valid signature but missing pinned public key -> fail-closed lease_invalid
      storage.upsertLeaseState(toLeaseRecord(signed));
      const guardNoKey = new LeaseGuard({
        repository: storage,
        hubPublicKey: null,
        now: () => new Date('2026-12-19T10:00:00.000Z'),
      });
      const dNoKey = guardNoKey.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(dNoKey.allowed).toBe(false);
      if (!dNoKey.allowed) expect(dNoKey.reason).toBe('lease_invalid');

      // 4. Revoked = 1 -> lease_revoked
      storage.upsertLeaseState(toLeaseRecord(signed, { revoked: 1 }));
      const dRevoked = guard.checkCorporateAccess({ tenantId: 'ten_acme', userId: 'usr_alice' });
      expect(dRevoked.allowed).toBe(false);
      if (!dRevoked.allowed) expect(dRevoked.reason).toBe('lease_revoked');

      // 5. Expired (> 7 days) -> lease_expired
      storage.upsertLeaseState(toLeaseRecord(signed, { revoked: 0 }));
      const guardExpired = new LeaseGuard({
        repository: storage,
        hubPublicKey: hubKeys.publicPem,
        now: () => new Date('2026-12-25T10:00:01.000Z'),
      });
      const dExpired = guardExpired.checkCorporateAccess({
        tenantId: 'ten_acme',
        userId: 'usr_alice',
      });
      expect(dExpired.allowed).toBe(false);
      if (!dExpired.allowed) expect(dExpired.reason).toBe('lease_expired');

      // 6. summarizeLeaseState reports expiring_soon when < 24h left
      const summarySoon = summarizeLeaseState(toLeaseRecord(signed), {
        hubPublicKey: hubKeys.publicPem,
        now: new Date('2026-12-24T18:00:00.000Z'),
      });
      expect(summarySoon.state).toBe('expiring_soon');
      expect(summarySoon.remaining_ms).toBe(16 * 60 * 60 * 1000);
    } finally {
      storage.close();
    }
  });
});
