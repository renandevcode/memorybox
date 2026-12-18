import {
  generateUlid,
  type SendNotificationResponse,
  type TeamSummaryResponse,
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
  type FixtureRole,
  type RlsHarness,
  type TenantFixture,
} from './support.js';

let h: RlsHarness;
let server: FastifyInstance;
let tenantA: TenantFixture;
let tenantB: TenantFixture;
let nowDate = new Date();

beforeAll(async () => {
  h = await openRlsHarness(8);
  tenantA = await seedTenant(h.fixturePool, 'suma');
  tenantB = await seedTenant(h.fixturePool, 'sumb');
  nowDate = new Date();
  server = createSyncHubServer({
    pool: h.appPool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
    now: () => nowDate,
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
      did: options.deviceId ?? `dev_summary_${role}`,
      acl_v: options.aclVersion ?? fixture.aclVersion,
    },
    TEST_SESSION_SECRET,
    { now: nowDate },
  );
}

describe('GET /v1/summary — PostgreSQL 16 + RLS integration', () => {
  it('isolates summary strictly between tenant_a and tenant_b, enforces notification privacy, excludes proposed/rejected from approved_items, and denies revoked members with 403 LEASE_REVOKED', async () => {
    const memberA = tokenFor(tenantA, 'member');
    const adminA = tokenFor(tenantA, 'admin');
    const ownerA = tokenFor(tenantA, 'owner');
    const viewerA = tokenFor(tenantA, 'viewer');
    const revokedA = tokenFor(tenantA, 'revoked');
    const ownerB = tokenFor(tenantB, 'owner');

    const approvedItemIdA = generateUlid();
    const proposedItemIdA = generateUlid();
    const rejectedItemIdA = generateUlid();
    const approvedItemIdB = generateUlid();

    // 1. Tenant A proposes 3 decisions: one approved, one left proposed, one rejected.
    const proposeApprovedA = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: tenantA.tenantId,
        device_id: 'dev_summary_member',
        entity_id: approvedItemIdA,
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        policy_version_seen: tenantA.aclVersion,
        payload: {
          scope: 'project',
          project_id: tenantA.projectId,
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Tenant A approved RLS decision',
          summary: 'Enforce FORCE ROW LEVEL SECURITY everywhere.',
          body_md: 'Detailed body for Tenant A decision.',
          commit_sha: 'abcdef1234567',
          related_paths: ['packages/sync-hub/migrations/0002_rls_and_grants.sql'],
          source_ref: 'test:summary',
        },
      },
    });
    expect(proposeApprovedA.statusCode).toBe(200);

    const approveResA = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${approvedItemIdA}/approve`,
      headers: { authorization: `Bearer ${adminA}` },
      payload: { expected_version: 1, reason: 'Approved for sprint summary test' },
    });
    expect(approveResA.statusCode).toBe(200);

    const proposePendingA = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: tenantA.tenantId,
        device_id: 'dev_summary_member',
        entity_id: proposedItemIdA,
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        policy_version_seen: tenantA.aclVersion,
        payload: {
          scope: 'project',
          project_id: tenantA.projectId,
          epistemic_type: 'decision',
          origin: 'agent',
          title: 'Tenant A unapproved draft',
          summary: 'Still in quarantine.',
          body_md: 'Draft body.',
          source_ref: 'test:summary',
        },
      },
    });
    expect(proposePendingA.statusCode).toBe(200);

    const proposeRejectA = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: tenantA.tenantId,
        device_id: 'dev_summary_member',
        entity_id: rejectedItemIdA,
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        policy_version_seen: tenantA.aclVersion,
        payload: {
          scope: 'project',
          project_id: tenantA.projectId,
          epistemic_type: 'gotcha',
          origin: 'agent',
          title: 'Tenant A rejected gotcha',
          summary: 'Rejected during review.',
          body_md: 'Rejected body.',
          source_ref: 'test:summary',
        },
      },
    });
    expect(proposeRejectA.statusCode).toBe(200);

    const rejectResA = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${rejectedItemIdA}/reject`,
      headers: { authorization: `Bearer ${adminA}` },
      payload: { expected_version: 1, reason: 'Outdated assumption' },
    });
    expect(rejectResA.statusCode).toBe(200);

    // 2. Private notification in Tenant A: member -> owner (viewer is NOT a participant!)
    const sendNotifyRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        to_principal_id: tenantA.principals.owner,
        project_id: tenantA.projectId,
        summary: 'Private notice between member and owner only',
        urgent: false,
      },
    });
    expect(sendNotifyRes.statusCode).toBe(201);
    const sentNotify = sendNotifyRes.json<SendNotificationResponse>();

    const ackNotifyRes = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${sentNotify.notification.id}/ack`,
      headers: { authorization: `Bearer ${ownerA}` },
      payload: {},
    });
    expect(ackNotifyRes.statusCode).toBe(200);

    // 3. Tenant B creates & approves its own decision
    const proposeB = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${ownerB}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: tenantB.tenantId,
        device_id: 'dev_summary_owner',
        entity_id: approvedItemIdB,
        expected_version: 0,
        operation_type: 'PROPOSE_ITEM',
        policy_version_seen: tenantB.aclVersion,
        payload: {
          scope: 'project',
          project_id: tenantB.projectId,
          epistemic_type: 'decision',
          origin: 'human',
          title: 'Tenant B secret roadmap decision',
          summary: 'Strictly isolated to tenant B.',
          body_md: 'Confidential tenant B details.',
          source_ref: 'test:summary',
        },
      },
    });
    expect(proposeB.statusCode).toBe(200);

    const approveB = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${approvedItemIdB}/approve`,
      headers: { authorization: `Bearer ${ownerB}` },
      payload: { expected_version: 1 },
    });
    expect(approveB.statusCode).toBe(200);

    // 4. Revoked member in Tenant A is denied with 403 LEASE_REVOKED
    const revokedRes = await server.inject({
      method: 'GET',
      url: '/v1/summary?since=1d',
      headers: { authorization: `Bearer ${revokedA}` },
    });
    expect(revokedRes.statusCode).toBe(403);
    expect(revokedRes.json()).toMatchObject({ code: 'LEASE_REVOKED' });

    // 5. Viewer in Tenant A (not participant in member->owner notify) sees Tenant A decisions & governance,
    //    NEVER sees Tenant B data, NEVER sees member->owner SEND_NOTIFY/ACK_NOTIFY, and NEVER sees proposed/rejected in approved_items
    const viewerSummaryRes = await server.inject({
      method: 'GET',
      url: '/v1/summary?since=1d',
      headers: { authorization: `Bearer ${viewerA}` },
    });
    expect(viewerSummaryRes.statusCode).toBe(200);
    const viewerSummary = viewerSummaryRes.json<TeamSummaryResponse>();

    expect(viewerSummary.tenant_id).toBe(tenantA.tenantId);
    expect(viewerSummary.approved_items.map((item) => item.id)).toEqual([approvedItemIdA]);
    // seedTenant seeds 2 initial PROPOSE_ITEM events + 3 pushed by this test = 5
    expect(viewerSummary.ledger_counts.PROPOSE_ITEM).toBe(5);
    expect(viewerSummary.ledger_counts.APPROVE_ITEM).toBe(1);
    expect(viewerSummary.ledger_counts.REJECT_ITEM).toBe(1);
    expect(viewerSummary.ledger_counts.SEND_NOTIFY).toBe(0);
    expect(viewerSummary.ledger_counts.ACK_NOTIFY).toBe(0);
    expect(JSON.stringify(viewerSummary)).not.toContain(approvedItemIdB);
    expect(JSON.stringify(viewerSummary)).not.toContain('Tenant B secret roadmap decision');
    expect(JSON.stringify(viewerSummary)).not.toContain('Private notice between member and owner');

    // 6. Owner in Tenant A (recipient of the notification) DOES see their own SEND_NOTIFY and ACK_NOTIFY counts
    const ownerSummaryRes = await server.inject({
      method: 'GET',
      url: '/v1/summary?since=1d',
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(ownerSummaryRes.statusCode).toBe(200);
    const ownerSummary = ownerSummaryRes.json<TeamSummaryResponse>();
    expect(ownerSummary.ledger_counts.SEND_NOTIFY).toBe(1);
    expect(ownerSummary.ledger_counts.ACK_NOTIFY).toBe(1);
    expect(JSON.stringify(ownerSummary)).not.toContain(approvedItemIdB);

    // 7. Tenant B sees ONLY Tenant B's approved decision and events
    const tenantBSummaryRes = await server.inject({
      method: 'GET',
      url: '/v1/summary?since=1d',
      headers: { authorization: `Bearer ${ownerB}` },
    });
    expect(tenantBSummaryRes.statusCode).toBe(200);
    const tenantBSummary = tenantBSummaryRes.json<TeamSummaryResponse>();
    expect(tenantBSummary.tenant_id).toBe(tenantB.tenantId);
    expect(tenantBSummary.approved_items.map((item) => item.id)).toEqual([approvedItemIdB]);
    expect(JSON.stringify(tenantBSummary)).not.toContain(approvedItemIdA);
  });
});
