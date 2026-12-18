import {
  generateUlid,
  type QuickCaptureNoteResponse,
  type SyncPullResponse,
  type TeamReviewQueueResponse,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSyncHubServer, signSessionToken } from '../../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from '../support/lease-key.js';
import { TEST_SESSION_SECRET } from '../support/session-secret.js';
import {
  dropTenants,
  openRlsHarness,
  seedTenant,
  snapshotTenant,
  type FixtureRole,
  type RlsHarness,
  type TenantFixture,
} from './support.js';

let h: RlsHarness;
let server: FastifyInstance;
let tenantA: TenantFixture;
let tenantB: TenantFixture;

beforeAll(async () => {
  h = await openRlsHarness(8);
  tenantA = await seedTenant(h.fixturePool, 'capa');
  tenantB = await seedTenant(h.fixturePool, 'capb');
  server = createSyncHubServer({
    pool: h.appPool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await server?.close();
  if (h !== undefined) {
    await dropTenants(
      h.fixturePool,
      [tenantA, tenantB].filter((t): t is TenantFixture => t !== undefined).map((t) => t.tenantId),
    );
    await h.close();
  }
});

function tokenFor(
  fixture: TenantFixture,
  role: FixtureRole,
  options: { deviceId?: string; aclVersion?: number } = {},
): string {
  return signSessionToken(
    {
      sub: fixture.principals[role],
      tid: fixture.tenantId,
      did: options.deviceId ?? `dev_mobile_${role}`,
      acl_v: options.aclVersion ?? fixture.aclVersion,
    },
    TEST_SESSION_SECRET,
  );
}

describe('POST /v1/capture/note — Postgres 16 + RLS integration', () => {
  it('persists proposed item + PROPOSE_ITEM event visible in review queue & sync pull for tenant A only (isolated from tenant B)', async () => {
    const memberA = tokenFor(tenantA, 'member');
    const adminA = tokenFor(tenantA, 'admin');
    const adminB = tokenFor(tenantB, 'admin');
    const idempotencyKey = generateUlid();

    const captureRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        text: 'Mobile gotcha: avoid unbounded JSONB scans on mobile sync endpoints',
        project_id: tenantA.projectId,
        epistemic_type: 'gotcha',
        url: 'https://internal.example.com/rfc/41',
        source: 'apple-shortcuts',
        idempotency_key: idempotencyKey,
      },
    });

    expect(captureRes.statusCode).toBe(201);
    const body = captureRes.json() as QuickCaptureNoteResponse;
    expect(body.status).toBe('ACCEPTED');
    expect(body.scope).toBe('project');
    expect(body.project_id).toBe(tenantA.projectId);
    expect(body.lifecycle).toBe('proposed');
    expect(body.requires_human_approval).toBe(true);

    // Retry with same idempotency_key returns 200 ALREADY_PROCESSED without duplicating
    const retryRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        text: 'Mobile gotcha: avoid unbounded JSONB scans on mobile sync endpoints',
        project_id: tenantA.projectId,
        epistemic_type: 'gotcha',
        source: 'apple-shortcuts',
        idempotency_key: idempotencyKey,
      },
    });
    expect(retryRes.statusCode).toBe(200);
    const retryBody = retryRes.json() as QuickCaptureNoteResponse;
    expect(retryBody.status).toBe('ALREADY_PROCESSED');
    expect(retryBody.id).toBe(body.id);
    expect(retryBody.server_seq).toBe(body.server_seq);

    // Visible in tenant A review queue as proposed
    const queueA = await server.inject({
      method: 'GET',
      url: '/v1/review/queue',
      headers: { authorization: `Bearer ${adminA}` },
    });
    expect(queueA.statusCode).toBe(200);
    const queueABody = queueA.json() as TeamReviewQueueResponse;
    const capturedInQueue = queueABody.items.find((item) => item.id === body.id);
    expect(capturedInQueue).toBeDefined();
    expect(capturedInQueue?.lifecycle).toBe('proposed');
    expect(capturedInQueue?.epistemic_type).toBe('gotcha');

    // Visible in tenant A sync pull
    const pullA = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull?since_seq=0',
      headers: { authorization: `Bearer ${memberA}` },
    });
    expect(pullA.statusCode).toBe(200);
    const pullABody = pullA.json() as SyncPullResponse;
    expect(pullABody.events.some((ev) => ev.entity_id === body.id)).toBe(true);

    // Strictly isolated from tenant B (RLS)
    const queueB = await server.inject({
      method: 'GET',
      url: '/v1/review/queue',
      headers: { authorization: `Bearer ${adminB}` },
    });
    expect(queueB.statusCode).toBe(200);
    expect((queueB.json() as TeamReviewQueueResponse).items.some((i) => i.id === body.id)).toBe(
      false,
    );

    const pullB = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull?since_seq=0',
      headers: { authorization: `Bearer ${adminB}` },
    });
    expect(pullB.statusCode).toBe(200);
    expect((pullB.json() as SyncPullResponse).events.some((ev) => ev.entity_id === body.id)).toBe(
      false,
    );
  });

  it('blocks viewer, revoked member, cross-tenant project_id, and secret payloads with zero DB writes', async () => {
    const before = await snapshotTenant(h.fixturePool, tenantA.tenantId);

    const viewerRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenFor(tenantA, 'viewer')}` },
      payload: { text: 'Viewer cannot propose via mobile capture' },
    });
    expect(viewerRes.statusCode).toBe(403);
    expect(viewerRes.json().code).toBe('FORBIDDEN_ROLE');

    const revokedRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenFor(tenantA, 'revoked')}` },
      payload: { text: 'Revoked member cannot propose via mobile capture' },
    });
    expect(revokedRes.statusCode).toBe(403);
    expect(revokedRes.json().code).toBe('UNAUTHORIZED_REVOKED');

    // Cross-tenant project_id blocked by composite FK + RLS
    const crossProjectRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenFor(tenantA, 'member')}` },
      payload: {
        text: 'Attempting to attach note to tenant B project',
        project_id: tenantB.projectId,
      },
    });
    expect(crossProjectRes.statusCode).toBe(422);
    expect(crossProjectRes.json().code).toBe('INVALID_REFERENCE');

    const fakeAwsKey = 'AKIAIOSFODNN7EXAMPLE';
    const secretRes = await server.inject({
      method: 'POST',
      url: '/v1/capture/note',
      headers: { authorization: `Bearer ${tokenFor(tenantA, 'member')}` },
      payload: { text: `Leaked key ${fakeAwsKey} on mobile` },
    });
    expect(secretRes.statusCode).toBe(422);
    expect(secretRes.json().code).toBe('SECRET_DETECTED');
    expect(secretRes.body).not.toContain(fakeAwsKey);

    const after = await snapshotTenant(h.fixturePool, tenantA.tenantId);
    expect(after).toEqual(before);
  });
});
