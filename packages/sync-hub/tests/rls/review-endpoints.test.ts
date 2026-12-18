import {
  generateUlid,
  type SyncPullResponse,
  type SyncPushAcceptedResponse,
  type SyncPushConflictResponse,
  type TeamReviewApproveResponse,
  type TeamReviewQueueResponse,
  type TeamReviewRejectResponse,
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
  tenantA = await seedTenant(h.fixturePool, 'reva');
  tenantB = await seedTenant(h.fixturePool, 'revb');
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
      did: options.deviceId ?? `dev_${role}`,
      acl_v: options.aclVersion ?? fixture.aclVersion,
    },
    TEST_SESSION_SECRET,
  );
}

const push = (token: string, payload: Record<string, unknown>) =>
  server.inject({
    method: 'POST',
    url: '/v1/sync/push',
    headers: { authorization: `Bearer ${token}` },
    payload,
  });

const pull = (token: string, query = '') =>
  server.inject({
    method: 'GET',
    url: `/v1/sync/pull${query}`,
    headers: { authorization: `Bearer ${token}` },
  });

const getQueue = (token: string, query = '') =>
  server.inject({
    method: 'GET',
    url: `/v1/review/queue${query}`,
    headers: { authorization: `Bearer ${token}` },
  });

const approveItem = (token: string, itemId: string, payload: Record<string, unknown>) =>
  server.inject({
    method: 'POST',
    url: `/v1/review/items/${itemId}/approve`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });

const rejectItem = (token: string, itemId: string, payload: Record<string, unknown>) =>
  server.inject({
    method: 'POST',
    url: `/v1/review/items/${itemId}/reject`,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });

function makeProposeEnvelope(
  fixture: TenantFixture,
  entityId: string,
  overrides: {
    deviceId?: string;
    expectedVersion?: number;
    title?: string;
    summary?: string;
    bodyMd?: string;
  } = {},
): Record<string, unknown> {
  return {
    operation_id: generateUlid(),
    tenant_id: fixture.tenantId,
    device_id: overrides.deviceId ?? 'dev_member',
    entity_id: entityId,
    expected_version: overrides.expectedVersion ?? 0,
    operation_type: 'PROPOSE_ITEM',
    policy_version_seen: fixture.aclVersion,
    payload: {
      scope: 'project',
      project_id: fixture.projectId,
      epistemic_type: 'decision',
      origin: 'agent',
      title: overrides.title ?? 'Adopt structured logging with Pino',
      summary: overrides.summary ?? 'Emit JSON logs with redaction across all services.',
      body_md: overrides.bodyMd ?? 'Use pino with standard request_id correlation.',
      related_paths: ['packages/sync-hub/src/server.ts'],
      source_ref: 'session:review-test',
    },
  };
}

describe('Team review governance endpoints on PostgreSQL 16 + RLS', () => {
  it('blocks member, viewer, and revoked users on approve/reject without mutating DB', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const viewerToken = tokenFor(tenantA, 'viewer');
    const revokedToken = tokenFor(tenantA, 'revoked');
    const entityId = generateUlid();

    const pushed = await push(memberToken, makeProposeEnvelope(tenantA, entityId));
    expect(pushed.statusCode).toBe(200);

    // member & viewer can inspect the queue (READ), revoked gets 403 LEASE_REVOKED
    const memberQueue = await getQueue(memberToken, `?project_id=${tenantA.projectId}`);
    expect(memberQueue.statusCode).toBe(200);
    expect(memberQueue.json<TeamReviewQueueResponse>().items.map((i) => i.id)).toContain(entityId);

    const revokedQueue = await getQueue(revokedToken);
    expect(revokedQueue.statusCode).toBe(403);
    expect(revokedQueue.json()).toMatchObject({ code: 'LEASE_REVOKED' });

    const before = await snapshotTenant(h.fixturePool, tenantA.tenantId);

    // member, viewer -> 403 FORBIDDEN_ROLE; revoked -> 403 UNAUTHORIZED_REVOKED
    for (const [token, expectedCode] of [
      [memberToken, 'FORBIDDEN_ROLE'],
      [viewerToken, 'FORBIDDEN_ROLE'],
      [revokedToken, 'UNAUTHORIZED_REVOKED'],
    ] as const) {
      const a = await approveItem(token, entityId, { expected_version: 1 });
      expect(a.statusCode).toBe(403);
      expect(a.json()).toMatchObject({ code: expectedCode });

      const r = await rejectItem(token, entityId, { expected_version: 1, reason: 'Denied' });
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ code: expectedCode });
    }

    const after = await snapshotTenant(h.fixturePool, tenantA.tenantId);
    expect(after).toEqual(before);
  });

  it('admin approves PROPOSE_ITEM -> active with approved_by/approved_at, VERSION_CONFLICT guard, idempotency, and pull propagation', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const adminToken = tokenFor(tenantA, 'admin');
    const entityId = generateUlid();

    const pushed = await push(memberToken, makeProposeEnvelope(tenantA, entityId));
    expect(pushed.statusCode).toBe(200);
    const pushBody = pushed.json<SyncPushAcceptedResponse>();

    // Wrong expected_version -> 409 VERSION_CONFLICT without mutation
    const staleApprove = await approveItem(adminToken, entityId, { expected_version: 99 });
    expect(staleApprove.statusCode).toBe(409);
    expect(staleApprove.json()).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: 1, current_lifecycle: 'proposed' },
    });

    // Valid approve with idempotency operation_id
    const approveOpId = generateUlid();
    const approved = await approveItem(adminToken, entityId, {
      expected_version: 1,
      operation_id: approveOpId,
      reason: 'Aligned with observability standards',
    });
    expect(approved.statusCode).toBe(200);
    const approvedBody = approved.json<TeamReviewApproveResponse>();
    expect(approvedBody).toMatchObject({
      status: 'APPROVED',
      action: 'APPROVE_ITEM',
      operation_id: approveOpId,
      superseded_item: null,
      item: {
        id: entityId,
        lifecycle: 'active',
        approved_by: tenantA.principals.admin,
        version: 2,
      },
    });
    expect(approvedBody.item.approved_at).not.toBeNull();
    expect(approvedBody.server_seq).toBeGreaterThan(pushBody.server_seq);

    // Retry with same operation_id -> 200 ALREADY_PROCESSED without duplicate event
    const retried = await approveItem(adminToken, entityId, {
      expected_version: 1,
      operation_id: approveOpId,
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json<TeamReviewApproveResponse>()).toMatchObject({
      status: 'ALREADY_PROCESSED',
      server_seq: approvedBody.server_seq,
      operation_id: approveOpId,
    });

    // Pull returns the APPROVE_ITEM event
    const pulled = await pull(memberToken, `?since_seq=${pushBody.server_seq}`);
    expect(pulled.statusCode).toBe(200);
    const approveEvent = pulled
      .json<SyncPullResponse>()
      .events.find((e) => e.operation_id === approveOpId);
    expect(approveEvent).toMatchObject({
      operation_type: 'APPROVE_ITEM',
      entity_id: entityId,
      actor_id: tenantA.principals.admin,
      expected_version: 1,
      resulting_version: 2,
      payload: {
        lifecycle: 'active',
        approved_by: tenantA.principals.admin,
        reason: 'Aligned with observability standards',
        superseded_item: null,
      },
    });
  });

  it('owner approves SUPERSEDE_ITEM -> replacement active and original target superseded atomically', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const ownerToken = tokenFor(tenantA, 'owner');
    const originalId = generateUlid();
    const replacementId = generateUlid();

    // 1. Propose + approve original item
    expect((await push(memberToken, makeProposeEnvelope(tenantA, originalId))).statusCode).toBe(
      200,
    );
    const approveOriginal = await approveItem(ownerToken, originalId, { expected_version: 1 });
    expect(approveOriginal.statusCode).toBe(200);
    expect(approveOriginal.json<TeamReviewApproveResponse>().item.version).toBe(2);

    // 2. Member pushes SUPERSEDE_ITEM referencing original (v2 -> target bumps to v3, replacement born proposed v1)
    const supersedePush = await push(memberToken, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_member',
      entity_id: originalId,
      expected_version: 2,
      operation_type: 'SUPERSEDE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        replacement_id: replacementId,
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Adopt structured logging with Pino v2',
        summary: 'Add mandatory OpenTelemetry trace_id fields.',
        body_md: 'Upgrade logging middleware to inject trace_id and span_id.',
        related_paths: ['packages/sync-hub/src/server.ts'],
        source_ref: 'session:supersede-test',
      },
    });
    expect(supersedePush.statusCode).toBe(200);
    const supersedeSeq = supersedePush.json<SyncPushAcceptedResponse>().server_seq;

    // 3. Owner approves replacement -> replacement active (v2), original superseded (v4) atomically
    const approveReplacement = await approveItem(ownerToken, replacementId, {
      expected_version: 1,
      reason: 'Supersedes v1 logging standard',
    });
    expect(approveReplacement.statusCode).toBe(200);
    const body = approveReplacement.json<TeamReviewApproveResponse>();
    expect(body.status).toBe('APPROVED');
    expect(body.action).toBe('APPROVE_ITEM');
    expect(body.item).toMatchObject({
      id: replacementId,
      lifecycle: 'active',
      replaces_id: originalId,
      approved_by: tenantA.principals.owner,
      version: 2,
    });
    expect(body.superseded_item).toMatchObject({
      id: originalId,
      lifecycle: 'superseded',
      version: 4,
    });
    expect(body.superseded_item?.valid_to).not.toBeNull();

    // Verify pull event carries superseded_item metadata for Daemon projection
    const pulled = await pull(memberToken, `?since_seq=${supersedeSeq}`);
    expect(pulled.statusCode).toBe(200);
    const ev = pulled
      .json<SyncPullResponse>()
      .events.find((e) => e.entity_id === replacementId && e.operation_type === 'APPROVE_ITEM');
    expect(ev?.payload).toMatchObject({
      lifecycle: 'active',
      replaces_id: originalId,
      superseded_item: {
        id: originalId,
        lifecycle: 'superseded',
        version: 4,
      },
    });
  });

  it('lists contested items with CONFLICT_CONTESTED history and resolves via keep_current, apply_conflict_event, and replace_content', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const adminToken = tokenFor(tenantA, 'admin');

    // --- Scenario A: apply_conflict_event ---
    const entityA = generateUlid();
    expect(
      (
        await push(
          memberToken,
          makeProposeEnvelope(tenantA, entityA, {
            title: 'Initial v1 decision',
            summary: 'Initial summary',
            bodyMd: 'Initial body content.',
          }),
        )
      ).statusCode,
    ).toBe(200);

    // Conflicting write with stale expected_version=0 -> CONFLICT_CONTESTED
    const conflictPushA = await push(
      memberToken,
      makeProposeEnvelope(tenantA, entityA, {
        title: 'Competing v2 decision',
        summary: 'Competing summary from dev 2',
        bodyMd: 'Competing body content that won the discussion.',
      }),
    );
    expect(conflictPushA.statusCode).toBe(409);
    const conflictBodyA = conflictPushA.json<SyncPushConflictResponse>();
    expect(conflictBodyA.status).toBe('CONFLICT_CONTESTED');

    // Queue surfaces entityA as contested with the CONFLICT_CONTESTED event attached
    const queueRes = await getQueue(adminToken, '?status=contested');
    expect(queueRes.statusCode).toBe(200);
    const contestedItem = queueRes
      .json<TeamReviewQueueResponse>()
      .items.find((i) => i.id === entityA);
    expect(contestedItem).toBeDefined();
    expect(contestedItem?.lifecycle).toBe('contested');
    expect(contestedItem?.version).toBe(conflictBodyA.current_version);
    expect(contestedItem?.conflicts).toHaveLength(1);
    expect(contestedItem?.conflicts[0]).toMatchObject({
      server_seq: conflictBodyA.server_seq,
      incoming_title: 'Competing v2 decision',
      incoming_summary: 'Competing summary from dev 2',
    });

    // Attempting plain approve without resolve_conflict -> 409 CONFLICT_RESOLUTION_REQUIRED
    const blockedApprove = await approveItem(adminToken, entityA, {
      expected_version: conflictBodyA.current_version,
    });
    expect(blockedApprove.statusCode).toBe(409);
    expect(blockedApprove.json()).toMatchObject({ code: 'CONFLICT_RESOLUTION_REQUIRED' });

    // Resolve using apply_conflict_event -> promotes competing payload to active
    const resolvedA = await approveItem(adminToken, entityA, {
      expected_version: conflictBodyA.current_version,
      resolve_conflict: true,
      resolution_strategy: 'apply_conflict_event',
      conflict_event_seq: conflictBodyA.server_seq,
      reason: 'Dev 2 approach is cleaner',
    });
    expect(resolvedA.statusCode).toBe(200);
    const resolvedBodyA = resolvedA.json<TeamReviewApproveResponse>();
    expect(resolvedBodyA).toMatchObject({
      status: 'APPROVED',
      action: 'RESOLVE_CONTESTED',
      resolution_strategy: 'apply_conflict_event',
      item: {
        id: entityA,
        lifecycle: 'active',
        title: 'Competing v2 decision',
        summary: 'Competing summary from dev 2',
        body_md: 'Competing body content that won the discussion.',
        approved_by: tenantA.principals.admin,
      },
    });

    // Pull exposes RESOLVE_CONTESTED event
    const pullAfterA = await pull(memberToken, `?since_seq=${conflictBodyA.server_seq}`);
    expect(pullAfterA.statusCode).toBe(200);
    expect(
      pullAfterA
        .json<SyncPullResponse>()
        .events.find((e) => e.entity_id === entityA && e.operation_type === 'RESOLVE_CONTESTED'),
    ).toMatchObject({
      payload: {
        lifecycle: 'active',
        title: 'Competing v2 decision',
        resolution_strategy: 'apply_conflict_event',
        conflict_event_seq: conflictBodyA.server_seq,
      },
    });

    // --- Scenario B: replace_content ---
    const entityB = generateUlid();
    expect((await push(memberToken, makeProposeEnvelope(tenantA, entityB))).statusCode).toBe(200);
    const conflictPushB = await push(
      memberToken,
      makeProposeEnvelope(tenantA, entityB, { title: 'Competing B' }),
    );
    expect(conflictPushB.statusCode).toBe(409);
    const verB = conflictPushB.json<SyncPushConflictResponse>().current_version;

    const resolvedB = await approveItem(adminToken, entityB, {
      expected_version: verB,
      resolve_conflict: true,
      resolution_strategy: 'replace_content',
      override: {
        title: 'Merged decision B',
        summary: 'Combined both proposals safely.',
        body_md: 'Final reconciled architecture guidance.',
      },
      reason: 'Merged manually by admin',
    });
    expect(resolvedB.statusCode).toBe(200);
    expect(resolvedB.json<TeamReviewApproveResponse>().item).toMatchObject({
      id: entityB,
      lifecycle: 'active',
      title: 'Merged decision B',
      summary: 'Combined both proposals safely.',
      body_md: 'Final reconciled architecture guidance.',
    });

    // --- Scenario C: keep_current ---
    const entityC = generateUlid();
    expect(
      (await push(memberToken, makeProposeEnvelope(tenantA, entityC, { title: 'Keep original C' })))
        .statusCode,
    ).toBe(200);
    const conflictPushC = await push(
      memberToken,
      makeProposeEnvelope(tenantA, entityC, { title: 'Discard competing C' }),
    );
    expect(conflictPushC.statusCode).toBe(409);
    const verC = conflictPushC.json<SyncPushConflictResponse>().current_version;

    const resolvedC = await approveItem(adminToken, entityC, {
      expected_version: verC,
      resolve_conflict: true,
      resolution_strategy: 'keep_current',
    });
    expect(resolvedC.statusCode).toBe(200);
    expect(resolvedC.json<TeamReviewApproveResponse>().item).toMatchObject({
      id: entityC,
      lifecycle: 'active',
      title: 'Keep original C',
    });
  });

  it('admin rejects proposed item -> rejected + REJECT_ITEM event pullable', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const adminToken = tokenFor(tenantA, 'admin');
    const entityId = generateUlid();

    const pushed = await push(
      memberToken,
      makeProposeEnvelope(tenantA, entityId, { title: 'Disable RLS in staging' }),
    );
    expect(pushed.statusCode).toBe(200);
    const pushSeq = pushed.json<SyncPushAcceptedResponse>().server_seq;

    const rejected = await rejectItem(adminToken, entityId, {
      expected_version: 1,
      reason: 'RLS must remain enabled in all environments',
    });
    expect(rejected.statusCode).toBe(200);
    const rejectedBody = rejected.json<TeamReviewRejectResponse>();
    expect(rejectedBody).toMatchObject({
      status: 'REJECTED',
      action: 'REJECT_ITEM',
      reason: 'RLS must remain enabled in all environments',
      item: {
        id: entityId,
        lifecycle: 'rejected',
        version: 2,
      },
    });

    const pulled = await pull(memberToken, `?since_seq=${pushSeq}`);
    expect(pulled.statusCode).toBe(200);
    const ev = pulled
      .json<SyncPullResponse>()
      .events.find((e) => e.entity_id === entityId && e.operation_type === 'REJECT_ITEM');
    expect(ev?.payload).toMatchObject({
      lifecycle: 'rejected',
      rejected_by: tenantA.principals.admin,
      reason: 'RLS must remain enabled in all environments',
    });
  });

  it('enforces strict RLS isolation: admin of tenant_a never sees, approves, or rejects tenant_b items', async () => {
    const adminAToken = tokenFor(tenantA, 'admin');
    const memberBToken = tokenFor(tenantB, 'member');
    const tenantBEntityId = generateUlid();

    expect(
      (await push(memberBToken, makeProposeEnvelope(tenantB, tenantBEntityId))).statusCode,
    ).toBe(200);

    const beforeB = await snapshotTenant(h.fixturePool, tenantB.tenantId);

    const queueA = await getQueue(adminAToken);
    expect(queueA.statusCode).toBe(200);
    expect(queueA.json<TeamReviewQueueResponse>().items.map((i) => i.id)).not.toContain(
      tenantBEntityId,
    );
    expect(queueA.json<TeamReviewQueueResponse>().items.map((i) => i.id)).not.toContain(
      tenantB.orgItemId,
    );

    const crossApprove = await approveItem(adminAToken, tenantBEntityId, { expected_version: 1 });
    expect(crossApprove.statusCode).toBe(404);
    expect(crossApprove.json()).toMatchObject({ code: 'ENTITY_NOT_FOUND' });

    const crossReject = await rejectItem(adminAToken, tenantBEntityId, {
      expected_version: 1,
      reason: 'Cross-tenant attempt',
    });
    expect(crossReject.statusCode).toBe(404);
    expect(crossReject.json()).toMatchObject({ code: 'ENTITY_NOT_FOUND' });

    const afterB = await snapshotTenant(h.fixturePool, tenantB.tenantId);
    expect(afterB).toEqual(beforeB);
  });

  it('blocks secret promotion on approve (both stored item and replace_content override) with 422 SECRET_DETECTED and zero raw secret echo', async () => {
    const adminToken = tokenFor(tenantA, 'admin');
    const memberToken = tokenFor(tenantA, 'member');
    const leakedAwsKey = 'AKIAIOSFODNN7EXAMPLE';
    const leakedGithubTok = 'ghp_1234567890abcdef1234567890abcdef1234';

    // 1. Seed a proposed item directly in DB containing an AWS key (simulating legacy/out-of-band row)
    const dirtyItemId = generateUlid();
    await h.fixturePool.query(
      `INSERT INTO memory_items
         (id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, provenance_json, content_hash)
       VALUES ($1, $2, $3, 'project', 'gotcha', 'proposed', 'agent',
               'Dirty note', 'Contains credential', $4, '{}'::jsonb, $5)`,
      [
        dirtyItemId,
        tenantA.tenantId,
        tenantA.projectId,
        `Export AWS_ACCESS_KEY_ID=${leakedAwsKey}`,
        `sha256:${dirtyItemId}`,
      ],
    );

    const dirtyApprove = await approveItem(adminToken, dirtyItemId, { expected_version: 1 });
    expect(dirtyApprove.statusCode).toBe(422);
    expect(dirtyApprove.json()).toMatchObject({ code: 'SECRET_DETECTED' });
    expect(dirtyApprove.body).not.toContain(leakedAwsKey);

    // Confirm item stayed proposed (rollback)
    const checkDirty = await h.fixturePool.query<{ lifecycle: string }>(
      'SELECT lifecycle FROM memory_items WHERE id = $1',
      [dirtyItemId],
    );
    expect(checkDirty.rows[0]?.lifecycle).toBe('proposed');

    // 2. Contested item resolved with replace_content containing a GitHub PAT -> 422 SECRET_DETECTED
    const contestedId = generateUlid();
    expect((await push(memberToken, makeProposeEnvelope(tenantA, contestedId))).statusCode).toBe(
      200,
    );
    const conflictRes = await push(
      memberToken,
      makeProposeEnvelope(tenantA, contestedId, { title: 'Conflict for secret test' }),
    );
    expect(conflictRes.statusCode).toBe(409);
    const contestedVer = conflictRes.json<SyncPushConflictResponse>().current_version;

    const dirtyResolve = await approveItem(adminToken, contestedId, {
      expected_version: contestedVer,
      resolve_conflict: true,
      resolution_strategy: 'replace_content',
      override: {
        title: 'Merged with token',
        summary: 'Oops secret in override',
        body_md: `Use GITHUB_TOKEN=${leakedGithubTok}`,
      },
    });
    expect(dirtyResolve.statusCode).toBe(422);
    expect(dirtyResolve.json()).toMatchObject({ code: 'SECRET_DETECTED' });
    expect(dirtyResolve.body).not.toContain(leakedGithubTok);

    // Confirm contested item remained contested
    const checkContested = await h.fixturePool.query<{ lifecycle: string }>(
      'SELECT lifecycle FROM memory_items WHERE id = $1',
      [contestedId],
    );
    expect(checkContested.rows[0]?.lifecycle).toBe('contested');
  });
});
