import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LEASE_TTL_MS,
  SyncPullQuerySchema,
  SyncPullResponseSchema,
  SyncPushEnvelopeSchema,
  SyncPushResponseSchema,
  canonicalizeLeasePayload,
  createLeasePayload,
  deriveLeasePublicKeyPem,
  generateUlid,
  parseEd25519PrivateKey,
  signLease,
  verifyLeaseSignature,
} from '../src/index.js';

describe('Sync protocol Zod schemas', () => {
  const baseEnvelope = () => ({
    operation_id: generateUlid(),
    tenant_id: 'ten_alpha',
    device_id: 'dev_laptop_1',
    entity_id: generateUlid(),
    policy_version_seen: 1,
  });

  it('validates PROPOSE_ITEM for project and org scopes and rejects personal or lifecycle smuggling', () => {
    const projectPush = SyncPushEnvelopeSchema.safeParse({
      ...baseEnvelope(),
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      payload: {
        scope: 'project',
        project_id: 'prj_core',
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Use Postgres RLS for sync isolation',
        summary: 'All tenant tables enforce FORCE ROW LEVEL SECURITY.',
        body_md: 'Always bind SET LOCAL app.tenant_id inside every transaction.',
        source_ref: 'session:01JFA9X2K8M4P9Q3R7S5T1V2W3',
      },
    });
    expect(projectPush.success).toBe(true);

    const orgPush = SyncPushEnvelopeSchema.safeParse({
      ...baseEnvelope(),
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      payload: {
        scope: 'org',
        project_id: null,
        epistemic_type: 'constraint',
        origin: 'human',
        title: 'No plaintext secrets in shared memory',
        summary: 'Secret scanner blocks credentials before persistence.',
        body_md: 'Run scanFieldsForSecrets on all shared writes.',
        source_ref: 'cli:mb-note',
      },
    });
    expect(orgPush.success).toBe(true);

    // Personal scope must never be accepted in sync envelopes (Invariant 3)
    const personalPush = SyncPushEnvelopeSchema.safeParse({
      ...baseEnvelope(),
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      payload: {
        scope: 'personal',
        project_id: null,
        epistemic_type: 'gotcha',
        origin: 'human',
        title: 'Private note',
        summary: 'Private summary',
        body_md: 'Should stay local',
        source_ref: 'cli:mb-note',
      },
    });
    expect(personalPush.success).toBe(false);

    // Project scope requires project_id; org scope forbids project_id
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        payload: {
          scope: 'project',
          project_id: null,
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Missing project',
          summary: 'Summary',
          body_md: 'Body',
          source_ref: 'session:1',
        },
      }).success,
    ).toBe(false);

    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        payload: {
          scope: 'org',
          project_id: 'prj_should_not_be_here',
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Org with project',
          summary: 'Summary',
          body_md: 'Body',
          source_ref: 'session:1',
        },
      }).success,
    ).toBe(false);

    // Strict payload rejects attempting to smuggle lifecycle='active'
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        payload: {
          scope: 'org',
          project_id: null,
          epistemic_type: 'decision',
          origin: 'agent',
          lifecycle: 'active',
          title: 'Smuggled active',
          summary: 'Summary',
          body_md: 'Body',
          source_ref: 'session:1',
        },
      }).success,
    ).toBe(false);
  });

  it('validates SUPERSEDE_ITEM, SEND_NOTIFY (<= 280 chars) and ACK_NOTIFY rules', () => {
    const entityId = generateUlid();
    const replacementId = generateUlid();

    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        entity_id: entityId,
        expected_version: 1,
        operation_type: 'SUPERSEDE_ITEM',
        payload: {
          replacement_id: replacementId,
          scope: 'project',
          project_id: 'prj_1',
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Updated decision',
          summary: 'Replaces older ADR',
          body_md: 'Details',
          source_ref: 'session:2',
        },
      }).success,
    ).toBe(true);

    // Self-replacement and expected_version=0 are rejected
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        entity_id: entityId,
        expected_version: 1,
        operation_type: 'SUPERSEDE_ITEM',
        payload: {
          replacement_id: entityId,
          scope: 'org',
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Self replace',
          summary: 'Summary',
          body_md: 'Body',
          source_ref: 'session:2',
        },
      }).success,
    ).toBe(false);

    // SEND_NOTIFY enforces <= 280 chars and expected_version=0
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        payload: {
          to_principal_id: 'usr_bob',
          summary: 'A'.repeat(280),
        },
      }).success,
    ).toBe(true);

    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        payload: {
          to_principal_id: 'usr_bob',
          summary: 'A'.repeat(281),
        },
      }).success,
    ).toBe(false);

    // ACK_NOTIFY requires expected_version=1
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 1,
        operation_type: 'ACK_NOTIFY',
        payload: {},
      }).success,
    ).toBe(true);
    expect(
      SyncPushEnvelopeSchema.safeParse({
        ...baseEnvelope(),
        expected_version: 0,
        operation_type: 'ACK_NOTIFY',
        payload: {},
      }).success,
    ).toBe(false);
  });

  it('validates pull query defaults/bounds and deterministic push/pull response schemas', () => {
    expect(SyncPullQuerySchema.parse({})).toEqual({
      since_seq: 0,
      acl_version: undefined,
      limit: 100,
      tenant_id: undefined,
    });
    expect(SyncPullQuerySchema.parse({ since_seq: '42', limit: '500', acl_version: '3' })).toEqual({
      since_seq: 42,
      acl_version: 3,
      limit: 500,
      tenant_id: undefined,
    });
    expect(SyncPullQuerySchema.safeParse({ limit: '501' }).success).toBe(false);
    expect(SyncPullQuerySchema.safeParse({ since_seq: '-1' }).success).toBe(false);

    const opId = generateUlid();
    const entityId = generateUlid();
    expect(
      SyncPushResponseSchema.safeParse({
        status: 'ACCEPTED',
        operation_id: opId,
        entity_id: entityId,
        server_seq: 1,
        resulting_version: 1,
        lifecycle: 'proposed',
      }).success,
    ).toBe(true);
    expect(
      SyncPushResponseSchema.safeParse({
        status: 'CONFLICT_CONTESTED',
        code: 'CONFLICT_CONTESTED',
        operation_id: opId,
        entity_id: entityId,
        server_seq: 2,
        expected_version: 1,
        current_version: 3,
        lifecycle: 'contested',
        message: 'Conflict',
      }).success,
    ).toBe(true);
  });
});

describe('Ed25519 7-day Lease signing and verification', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  it('creates a +7 day lease payload, signs deterministically, and verifies with matching public key', () => {
    const issuedAt = new Date('2026-12-18T12:00:00.000Z');
    const payload = createLeasePayload({
      tenant_id: 'ten_alpha',
      user_id: 'usr_alice',
      device_id: 'dev_1',
      acl_version: 3,
      issued_at: issuedAt,
    });

    expect(Date.parse(payload.expires_at) - Date.parse(payload.issued_at)).toBe(LEASE_TTL_MS);
    expect(payload.expires_at).toBe('2026-12-25T12:00:00.000Z');
    expect(deriveLeasePublicKeyPem(privatePem)).toBe(publicPem);

    const signed = signLease(payload, privatePem);
    expect(verifyLeaseSignature(signed, publicPem)).toBe(true);
    expect(verifyLeaseSignature(signed, publicKey)).toBe(true);

    // Pull response schema accepts the signed lease cleanly
    expect(
      SyncPullResponseSchema.safeParse({
        events: [],
        next_cursor: 0,
        has_more: false,
        acl_version: 3,
        lease: signed,
      }).success,
    ).toBe(true);

    // Canonical bytes are deterministic
    expect(canonicalizeLeasePayload(payload).equals(canonicalizeLeasePayload({ ...payload }))).toBe(
      true,
    );
  });

  it('accepts base64-encoded and escaped-newline PEM inputs', () => {
    const base64Pem = Buffer.from(privatePem, 'utf8').toString('base64');
    const escapedPem = privatePem.replace(/\n/g, '\\n');

    expect(parseEd25519PrivateKey(base64Pem).asymmetricKeyType).toBe('ed25519');
    expect(parseEd25519PrivateKey(escapedPem).asymmetricKeyType).toBe('ed25519');

    const payload = createLeasePayload({
      tenant_id: 'ten_a',
      user_id: 'usr_1',
      device_id: 'dev_1',
      acl_version: 1,
      issued_at: new Date('2026-12-18T12:00:00.000Z'),
    });
    const signed = signLease(payload, base64Pem);
    expect(verifyLeaseSignature(signed, Buffer.from(publicPem, 'utf8').toString('base64'))).toBe(
      true,
    );
  });

  it('rejects tampered lease fields, wrong public key, malformed signatures, and non-Ed25519 keys', () => {
    const payload = createLeasePayload({
      tenant_id: 'ten_alpha',
      user_id: 'usr_alice',
      device_id: 'dev_1',
      acl_version: 2,
      issued_at: new Date('2026-12-18T12:00:00.000Z'),
    });
    const signed = signLease(payload, privatePem);

    expect(
      verifyLeaseSignature({ ...signed, expires_at: '2027-12-25T12:00:00.000Z' }, publicPem),
    ).toBe(false);
    expect(verifyLeaseSignature({ ...signed, acl_version: 99 }, publicPem)).toBe(false);
    expect(verifyLeaseSignature({ ...signed, tenant_id: 'ten_other' }, publicPem)).toBe(false);
    expect(verifyLeaseSignature({ ...signed, signature: 'AAAA' }, publicPem)).toBe(false);

    const otherKey = generateKeyPairSync('ed25519').publicKey;
    expect(verifyLeaseSignature(signed, otherKey)).toBe(false);

    const rsaKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(() => parseEd25519PrivateKey(rsaKey)).toThrow(/Ed25519/);
  });
});
