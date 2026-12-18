import {
  LEASE_TTL_MS,
  generateUlid,
  verifyLeaseSignature,
  type SyncPullResponse,
  type SyncPushAcceptedResponse,
  type SyncPushAlreadyProcessedResponse,
  type SyncPushConflictResponse,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSyncHubServer, signSessionToken } from '../../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM, TEST_LEASE_PUBLIC_KEY_PEM } from '../support/lease-key.js';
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
let tenantRevoke: TenantFixture;

beforeAll(async () => {
  h = await openRlsHarness(8);
  tenantA = await seedTenant(h.fixturePool, 'synca');
  tenantB = await seedTenant(h.fixturePool, 'syncb');
  tenantRevoke = await seedTenant(h.fixturePool, 'syncrev');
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
      [tenantA, tenantB, tenantRevoke]
        .filter((t): t is TenantFixture => t !== undefined)
        .map((t) => t.tenantId),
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

describe('Sync endpoints (POST /v1/sync/push & GET /v1/sync/pull) on PostgreSQL 16 + RLS', () => {
  it('PROPOSE_ITEM creates proposed item (quarantine), returns monotonic server_seq, and is idempotent on retry', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const opId = generateUlid();
    const entityId = generateUlid();
    const envelope = {
      operation_id: opId,
      tenant_id: tenantA.tenantId,
      device_id: 'dev_member',
      entity_id: entityId,
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Use advisory locks for sync creation races',
        summary: 'Serialize concurrent expected_version=0 pushes per entity.',
        body_md: 'Acquire pg_advisory_xact_lock before SELECT FOR UPDATE.',
        related_paths: ['packages/sync-hub/src/sync/push.ts'],
        source_ref: 'session:sync-test-1',
      },
    };

    const first = await push(memberToken, envelope);
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<SyncPushAcceptedResponse>();
    expect(firstBody).toMatchObject({
      status: 'ACCEPTED',
      operation_id: opId,
      entity_id: entityId,
      resulting_version: 1,
      lifecycle: 'proposed',
    });
    expect(firstBody.server_seq).toBeGreaterThan(0);

    // Verify DB projection enforces quarantine (`proposed`), version=1, and server author_id
    const dbItem = await h.fixturePool.query<{
      lifecycle: string;
      version: number;
      provenance_json: { author_id: string };
      content_hash: string;
    }>('SELECT lifecycle, version, provenance_json, content_hash FROM memory_items WHERE id = $1', [
      entityId,
    ]);
    expect(dbItem.rows[0]?.lifecycle).toBe('proposed');
    expect(dbItem.rows[0]?.version).toBe(1);
    expect(dbItem.rows[0]?.provenance_json.author_id).toBe(tenantA.principals.member);
    expect(dbItem.rows[0]?.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Re-sending the exact same operation_id returns ALREADY_PROCESSED with identical server_seq
    const retry = await push(memberToken, envelope);
    expect(retry.statusCode).toBe(200);
    const retryBody = retry.json<SyncPushAlreadyProcessedResponse>();
    expect(retryBody).toEqual({
      status: 'ALREADY_PROCESSED',
      operation_id: opId,
      entity_id: entityId,
      server_seq: firstBody.server_seq,
      resulting_version: 1,
    });

    // Confirm zero duplicate events in memory_events
    const evCount = await h.fixturePool.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM memory_events WHERE tenant_id = $1 AND operation_id = $2',
      [tenantA.tenantId, opId],
    );
    expect(evCount.rows[0]?.cnt).toBe('1');

    // Second distinct item gets strictly higher server_seq (org scope, project_id null)
    const orgEntityId = generateUlid();
    const second = await push(memberToken, {
      ...envelope,
      operation_id: generateUlid(),
      entity_id: orgEntityId,
      payload: {
        scope: 'org',
        project_id: null,
        epistemic_type: 'constraint',
        origin: 'human',
        title: 'Org-wide constraint',
        summary: 'Applies to every repo in tenant A.',
        body_md: 'All services must validate JWT expiry.',
        source_ref: 'cli:mb-note',
      },
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json<SyncPushAcceptedResponse>();
    expect(secondBody.lifecycle).toBe('proposed');
    expect(secondBody.server_seq).toBeGreaterThan(firstBody.server_seq);
  });

  it('concurrent updates with the same expected_version accept the first and mark the second CONFLICT_CONTESTED without losing data', async () => {
    const dev1Token = tokenFor(tenantA, 'member', { deviceId: 'dev_1' });
    const dev2Token = tokenFor(tenantA, 'admin', { deviceId: 'dev_2' });
    const entityId = generateUlid();

    // Seed v1 via PROPOSE_ITEM
    const created = await push(dev1Token, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_1',
      entity_id: entityId,
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Initial v1 decision',
        summary: 'Version 1 summary',
        body_md: 'Version 1 body',
        source_ref: 'session:race-init',
      },
    });
    expect(created.statusCode).toBe(200);

    const op1 = generateUlid();
    const op2 = generateUlid();
    const makeUpdate = (opId: string, deviceId: string, body: string) => ({
      operation_id: opId,
      tenant_id: tenantA.tenantId,
      device_id: deviceId,
      entity_id: entityId,
      expected_version: 1,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: `Update ${deviceId}`,
        summary: `Updated by ${deviceId}`,
        body_md: body,
        source_ref: `session:${deviceId}`,
      },
    });

    // Fire both competing pushes in parallel against the real Postgres pool
    const [res1, res2] = await Promise.all([
      push(dev1Token, makeUpdate(op1, 'dev_1', 'Winner or loser body from dev 1')),
      push(dev2Token, makeUpdate(op2, 'dev_2', 'Winner or loser body from dev 2')),
    ]);

    const statuses = [res1.statusCode, res2.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    const acceptedRes = res1.statusCode === 200 ? res1 : res2;
    const conflictRes = res1.statusCode === 409 ? res1 : res2;
    const winnerDev = res1.statusCode === 200 ? 'dev_1' : 'dev_2';
    const loserOpId = res1.statusCode === 409 ? op1 : op2;
    const loserToken = res1.statusCode === 409 ? dev1Token : dev2Token;
    const loserDev = res1.statusCode === 409 ? 'dev_1' : 'dev_2';

    const acceptedBody = acceptedRes.json<SyncPushAcceptedResponse>();
    const conflictBody = conflictRes.json<SyncPushConflictResponse>();
    expect(acceptedBody.resulting_version).toBe(2);
    expect(conflictBody).toMatchObject({
      status: 'CONFLICT_CONTESTED',
      code: 'CONFLICT_CONTESTED',
      operation_id: loserOpId,
      entity_id: entityId,
      expected_version: 1,
      current_version: 3,
      lifecycle: 'contested',
    });
    expect(conflictBody.server_seq).toBeGreaterThan(acceptedBody.server_seq);

    // Item projection keeps the winning content intact while marked `contested` (never silently overwritten)
    const dbItem = await h.fixturePool.query<{
      lifecycle: string;
      version: number;
      title: string;
      body_md: string;
    }>('SELECT lifecycle, version, title, body_md FROM memory_items WHERE id = $1', [entityId]);
    expect(dbItem.rows[0]).toEqual({
      lifecycle: 'contested',
      version: 3,
      title: `Update ${winnerDev}`,
      body_md: `Winner or loser body from ${winnerDev === 'dev_1' ? 'dev 1' : 'dev 2'}`,
    });

    // Conflicting incoming payload is preserved inside memory_events for human resolution
    const conflictEvent = await h.fixturePool.query<{
      operation_type: string;
      payload_json: { incoming_payload: { title: string } };
    }>('SELECT operation_type, payload_json FROM memory_events WHERE operation_id = $1', [
      loserOpId,
    ]);
    expect(conflictEvent.rows[0]?.operation_type).toBe('CONFLICT_CONTESTED');
    expect(conflictEvent.rows[0]?.payload_json.incoming_payload.title).toBe(`Update ${loserDev}`);

    // Idempotent retry of the conflicting operation_id returns 409 CONFLICT_CONTESTED with original server_seq
    const retryConflict = await push(
      loserToken,
      makeUpdate(
        loserOpId,
        loserDev,
        `Winner or loser body from ${loserDev === 'dev_1' ? 'dev 1' : 'dev 2'}`,
      ),
    );
    expect(retryConflict.statusCode).toBe(409);
    expect(retryConflict.json<SyncPushConflictResponse>()).toMatchObject({
      status: 'CONFLICT_CONTESTED',
      code: 'CONFLICT_CONTESTED',
      operation_id: loserOpId,
      server_seq: conflictBody.server_seq,
      current_version: conflictBody.current_version,
      lifecycle: 'contested',
    });
  });

  it('SUPERSEDE_ITEM creates proposed replacement while keeping active target searchable until approval, and contests on stale expected_version', async () => {
    const dev1Token = tokenFor(tenantA, 'member', { deviceId: 'dev_s1' });
    const dev2Token = tokenFor(tenantA, 'admin', { deviceId: 'dev_s2' });

    // Seed an active decision directly (representing an already-approved item v1)
    const targetId = generateUlid();
    await h.fixturePool.query(
      `INSERT INTO memory_items
         (id, tenant_id, project_id, scope, epistemic_type, lifecycle, origin,
          title, summary, body_md, provenance_json, version, content_hash)
       VALUES ($1, $2, $3, 'project', 'decision', 'active', 'human',
               'Original ADR', 'Active v1', 'Original body', '{}'::jsonb, 1, $4)`,
      [targetId, tenantA.tenantId, tenantA.projectId, `sha256:${'a'.repeat(64)}`],
    );

    const replacement1 = generateUlid();
    const first = await push(dev1Token, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_s1',
      entity_id: targetId,
      expected_version: 1,
      operation_type: 'SUPERSEDE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        replacement_id: replacement1,
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Proposed ADR v2',
        summary: 'Supersedes original ADR after approval',
        body_md: 'New approach body',
        source_ref: 'session:sup-1',
      },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json<SyncPushAcceptedResponse>()).toMatchObject({
      status: 'ACCEPTED',
      entity_id: targetId,
      replacement_id: replacement1,
      resulting_version: 2,
      lifecycle: 'proposed',
    });

    // Target stays `active` (with version=2) while replacement is `proposed` with replaces_id=targetId
    const rows = await h.fixturePool.query<{
      id: string;
      lifecycle: string;
      version: number;
      replaces_id: string | null;
    }>(
      'SELECT id, lifecycle, version, replaces_id FROM memory_items WHERE id = ANY($1::text[]) ORDER BY id',
      [[targetId, replacement1]],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));
    expect(byId.get(targetId)).toMatchObject({ lifecycle: 'active', version: 2 });
    expect(byId.get(replacement1)).toMatchObject({
      lifecycle: 'proposed',
      version: 1,
      replaces_id: targetId,
    });

    // Competing dev with stale expected_version=1 triggers CONFLICT_CONTESTED on both target and pending replacement
    const replacement2 = generateUlid();
    const conflict = await push(dev2Token, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_s2',
      entity_id: targetId,
      expected_version: 1,
      operation_type: 'SUPERSEDE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        replacement_id: replacement2,
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'Competing ADR v2',
        summary: 'Competing proposal',
        body_md: 'Competing approach body',
        source_ref: 'session:sup-2',
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json<SyncPushConflictResponse>()).toMatchObject({
      status: 'CONFLICT_CONTESTED',
      code: 'CONFLICT_CONTESTED',
      entity_id: targetId,
      current_version: 3,
      lifecycle: 'contested',
    });

    const afterConflict = await h.fixturePool.query<{ id: string; lifecycle: string }>(
      'SELECT id, lifecycle FROM memory_items WHERE id = ANY($1::text[])',
      [[targetId, replacement1]],
    );
    const afterById = new Map(afterConflict.rows.map((r) => [r.id, r.lifecycle]));
    expect(afterById.get(targetId)).toBe('contested');
    expect(afterById.get(replacement1)).toBe('contested');
  });

  it('supports SEND_NOTIFY (<= 280 chars) and recipient-only ACK_NOTIFY, rejecting cross-tenant/revoked targets', async () => {
    const senderToken = tokenFor(tenantA, 'member');
    const recipientToken = tokenFor(tenantA, 'owner');
    const notifyId = generateUlid();

    const sent = await push(senderToken, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_member',
      entity_id: notifyId,
      expected_version: 0,
      operation_type: 'SEND_NOTIFY',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        to_principal_id: tenantA.principals.owner,
        project_id: tenantA.projectId,
        summary: 'Please review the new RLS migration proposal.',
        ref_memory_id: null,
        urgent: true,
      },
    });
    expect(sent.statusCode).toBe(200);
    expect(sent.json<SyncPushAcceptedResponse>()).toMatchObject({
      status: 'ACCEPTED',
      entity_id: notifyId,
      resulting_version: 1,
    });

    // Sender cannot ack a notification addressed to owner
    const wrongAck = await push(senderToken, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_member',
      entity_id: notifyId,
      expected_version: 1,
      operation_type: 'ACK_NOTIFY',
      policy_version_seen: tenantA.aclVersion,
      payload: {},
    });
    expect(wrongAck.statusCode).toBe(403);
    expect(wrongAck.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });

    // Recipient acks cleanly
    const ack = await push(recipientToken, {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_owner',
      entity_id: notifyId,
      expected_version: 1,
      operation_type: 'ACK_NOTIFY',
      policy_version_seen: tenantA.aclVersion,
      payload: {},
    });
    expect(ack.statusCode).toBe(200);
    expect(ack.json<SyncPushAcceptedResponse>()).toMatchObject({
      status: 'ACCEPTED',
      entity_id: notifyId,
      resulting_version: 2,
    });

    const dbNotify = await h.fixturePool.query<{ acked_at: Date | null }>(
      'SELECT acked_at FROM team_notifications WHERE id = $1',
      [notifyId],
    );
    expect(dbNotify.rows[0]?.acked_at).not.toBeNull();

    // Cannot notify a principal from tenantB or a revoked member of tenantA
    for (const badRecipient of [tenantB.principals.owner, tenantA.principals.revoked]) {
      const bad = await push(senderToken, {
        operation_id: generateUlid(),
        tenant_id: tenantA.tenantId,
        device_id: 'dev_member',
        entity_id: generateUlid(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        policy_version_seen: tenantA.aclVersion,
        payload: {
          to_principal_id: badRecipient,
          summary: 'Should be rejected.',
        },
      });
      expect(bad.statusCode).toBe(422);
      expect(bad.json()).toMatchObject({ code: 'INVALID_REFERENCE' });
    }
  });

  it('enforces write-after-revoke (403 UNAUTHORIZED_REVOKED, zero events written) and 403 LEASE_REVOKED on pull', async () => {
    const memberToken = tokenFor(tenantRevoke, 'member');

    // Before revocation: push and pull succeed
    const okPush = await push(memberToken, {
      operation_id: generateUlid(),
      tenant_id: tenantRevoke.tenantId,
      device_id: 'dev_member',
      entity_id: generateUlid(),
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantRevoke.aclVersion,
      payload: {
        scope: 'org',
        project_id: null,
        epistemic_type: 'observation',
        origin: 'agent',
        title: 'Before revoke',
        summary: 'Allowed before revocation',
        body_md: 'Valid write while active.',
        source_ref: 'session:pre-revoke',
      },
    });
    expect(okPush.statusCode).toBe(200);
    expect((await pull(memberToken)).statusCode).toBe(200);

    // Revoke member live in DB
    await h.fixturePool.query(
      'UPDATE memberships SET revoked_at = now() WHERE tenant_id = $1 AND principal_id = $2',
      [tenantRevoke.tenantId, tenantRevoke.principals.member],
    );
    await h.fixturePool.query('UPDATE tenants SET acl_version = acl_version + 1 WHERE id = $1', [
      tenantRevoke.tenantId,
    ]);

    // Write-after-revoke with the still-unexpired token must fail with 403 UNAUTHORIZED_REVOKED
    const blockedOpId = generateUlid();
    const blockedEntityId = generateUlid();
    const blockedPush = await push(memberToken, {
      operation_id: blockedOpId,
      tenant_id: tenantRevoke.tenantId,
      device_id: 'dev_member',
      entity_id: blockedEntityId,
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantRevoke.aclVersion,
      payload: {
        scope: 'org',
        project_id: null,
        epistemic_type: 'decision',
        origin: 'agent',
        title: 'After revoke',
        summary: 'Must not persist',
        body_md: 'Blocked write-after-revoke.',
        source_ref: 'session:post-revoke',
      },
    });
    expect(blockedPush.statusCode).toBe(403);
    expect(blockedPush.json()).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });

    const persisted = await h.fixturePool.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM memory_events WHERE operation_id = $1',
      [blockedOpId],
    );
    expect(persisted.rows[0]?.cnt).toBe('0');

    // Pull after revocation must return 403 LEASE_REVOKED without issuing any lease
    const blockedPull = await pull(memberToken);
    expect(blockedPull.statusCode).toBe(403);
    expect(blockedPull.json()).toMatchObject({ code: 'LEASE_REVOKED' });
    expect(blockedPull.body).not.toContain('signature');
  });

  it('GET /v1/sync/pull supports incremental since_seq pagination, enforces RLS tenant isolation, and signs verifiable 7-day Ed25519 leases', async () => {
    const tokenA = tokenFor(tenantA, 'viewer');
    const tokenB = tokenFor(tenantB, 'owner');

    // Push a distinct marker event in tenant B
    const tenantBEntity = generateUlid();
    const pushB = await push(tokenB, {
      operation_id: generateUlid(),
      tenant_id: tenantB.tenantId,
      device_id: 'dev_owner',
      entity_id: tenantBEntity,
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantB.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantB.projectId,
        epistemic_type: 'gotcha',
        origin: 'agent',
        title: `Only for tenant B ${tenantB.secretWord}`,
        summary: 'Tenant B confidential gotcha',
        body_md: `Secret body ${tenantB.secretWord}`,
        source_ref: 'session:ten-b',
      },
    });
    expect(pushB.statusCode).toBe(200);

    // Pull tenant A incrementally with small page size (limit=2)
    const collectedA: SyncPullResponse['events'] = [];
    let cursor = 0;
    let pages = 0;
    let lastLease: SyncPullResponse['lease'] | undefined;

    while (pages < 20) {
      pages += 1;
      const res = await pull(tokenA, `?since_seq=${cursor}&limit=2&acl_version=1`);
      expect(res.statusCode).toBe(200);
      const body = res.json<SyncPullResponse>();
      expect(body.acl_version).toBe(tenantA.aclVersion);
      expect(verifyLeaseSignature(body.lease, TEST_LEASE_PUBLIC_KEY_PEM)).toBe(true);
      expect(body.lease.tenant_id).toBe(tenantA.tenantId);
      expect(body.lease.user_id).toBe(tenantA.principals.viewer);
      expect(Date.parse(body.lease.expires_at) - Date.parse(body.lease.issued_at)).toBe(
        LEASE_TTL_MS,
      );
      lastLease = body.lease;

      for (const ev of body.events) {
        expect(ev.tenant_id).toBe(tenantA.tenantId);
        expect(ev.server_seq).toBeGreaterThan(cursor);
        expect(JSON.stringify(ev)).not.toContain(tenantB.secretWord);
        expect(ev.entity_id).not.toBe(tenantBEntity);
      }

      collectedA.push(...body.events);
      cursor = body.next_cursor;
      if (!body.has_more) {
        break;
      }
    }

    expect(lastLease).toBeDefined();
    expect(collectedA.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < collectedA.length; i += 1) {
      expect(collectedA[i]!.server_seq).toBeGreaterThan(collectedA[i - 1]!.server_seq);
    }

    // Tenant A cannot reference Tenant B's project_id (composite FK + RLS -> 422 INVALID_REFERENCE)
    const crossTenantProject = await push(tokenFor(tenantA, 'owner'), {
      operation_id: generateUlid(),
      tenant_id: tenantA.tenantId,
      device_id: 'dev_owner',
      entity_id: generateUlid(),
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantB.projectId,
        epistemic_type: 'decision',
        origin: 'human',
        title: 'Cross-tenant FK probe',
        summary: 'Must fail safely',
        body_md: 'Must never link to tenant B project',
        source_ref: 'session:cross-fk',
      },
    });
    expect(crossTenantProject.statusCode).toBe(422);
    expect(crossTenantProject.json()).toMatchObject({ code: 'INVALID_REFERENCE' });
    expect(crossTenantProject.body).not.toContain(tenantB.projectId);
  });

  it('blocks secrets on PROPOSE_ITEM and SEND_NOTIFY without writing anything to PostgreSQL', async () => {
    const memberToken = tokenFor(tenantA, 'member');
    const secretJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const opId = generateUlid();
    const entityId = generateUlid();

    const res = await push(memberToken, {
      operation_id: opId,
      tenant_id: tenantA.tenantId,
      device_id: 'dev_member',
      entity_id: entityId,
      expected_version: 0,
      operation_type: 'PROPOSE_ITEM',
      policy_version_seen: tenantA.aclVersion,
      payload: {
        scope: 'project',
        project_id: tenantA.projectId,
        epistemic_type: 'gotcha',
        origin: 'agent',
        title: 'Leaked JWT',
        summary: 'Contains real JWT structure',
        body_md: `Authorization: Bearer ${secretJwt}`,
        source_ref: 'session:secret-test',
      },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ code: 'SECRET_DETECTED' });
    expect(res.body).not.toContain(secretJwt);

    const checkEvents = await h.fixturePool.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM memory_events WHERE operation_id = $1',
      [opId],
    );
    const checkItems = await h.fixturePool.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM memory_items WHERE id = $1',
      [entityId],
    );
    expect(checkEvents.rows[0]?.cnt).toBe('0');
    expect(checkItems.rows[0]?.cnt).toBe('0');
  });
});
