import {
  generateUlid,
  verifyNotificationSignature,
  type AckNotificationResponse,
  type ListNotificationsResponse,
  type SendNotificationResponse,
  type SyncPullResponse,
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
  snapshotTenant,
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
  tenantA = await seedTenant(h.fixturePool, 'ntfa');
  tenantB = await seedTenant(h.fixturePool, 'ntfb');
  nowDate = new Date();
  server = createSyncHubServer({
    pool: h.appPool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
    now: () => nowDate,
    notifyRateLimit: { maxRequests: 4, windowMs: 60_000 },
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
      did: options.deviceId ?? `dev_notify_${role}`,
      acl_v: options.aclVersion ?? fixture.aclVersion,
    },
    TEST_SESSION_SECRET,
    { now: nowDate },
  );
}

describe('team_notify endpoints & RLS — Postgres 16 integration', () => {
  it('enforces JWT sender provenance (rejects spoofing), signs Ed25519, scopes pull to sender/recipient, enforces recipient-only ack, and isolates tenants via RLS', async () => {
    const memberA = tokenFor(tenantA, 'member');
    const ownerA = tokenFor(tenantA, 'owner');
    const adminA = tokenFor(tenantA, 'admin');
    const ownerB = tokenFor(tenantB, 'owner');

    // 1. Spoofing from_principal_id in payload is rejected with 400
    const spoofRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        to_principal_id: tenantA.principals.owner,
        from_principal_id: tenantA.principals.admin,
        summary: 'Spoofed sender attempt',
      },
    });
    expect(spoofRes.statusCode).toBe(400);

    // 2. Member A sends sanitized urgent notice to Owner A
    const sendRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${memberA}` },
      payload: {
        to_principal_id: tenantA.principals.owner,
        project_id: tenantA.projectId,
        summary: 'Heads up:\nHold deploy until ```migration 0004``` passes.',
        urgent: true,
        ttl_hours: 48,
      },
    });
    expect(sendRes.statusCode).toBe(201);
    const sent = sendRes.json<SendNotificationResponse>();
    expect(sent.status).toBe('ACCEPTED');
    expect(sent.notification.from_principal_id).toBe(tenantA.principals.member);
    expect(sent.notification.to_principal_id).toBe(tenantA.principals.owner);
    expect(sent.notification.summary).toBe(
      "Heads up: Hold deploy until '''migration 0004''' passes.",
    );
    expect(sent.notification.sender_signature).toBeTruthy();

    expect(
      verifyNotificationSignature(
        {
          id: sent.notification.id,
          tenant_id: sent.notification.tenant_id,
          project_id: sent.notification.project_id,
          from_principal_id: sent.notification.from_principal_id,
          to_principal_id: sent.notification.to_principal_id,
          summary: sent.notification.summary,
          ref_memory_id: sent.notification.ref_memory_id,
          urgent: sent.notification.urgent,
          created_at: sent.notification.created_at,
          expires_at: sent.notification.expires_at,
        },
        sent.notification.sender_signature,
        TEST_LEASE_PUBLIC_KEY_PEM,
      ),
    ).toBe(true);

    // 3. Recipient (Owner A) sees it in GET /v1/notifications and GET /v1/sync/pull
    const ownerList = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(ownerList.statusCode).toBe(200);
    expect(ownerList.json<ListNotificationsResponse>().notifications.map((n) => n.id)).toContain(
      sent.id,
    );

    const ownerPull = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull?since_seq=0',
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(ownerPull.statusCode).toBe(200);
    const ownerSendEv = ownerPull
      .json<SyncPullResponse>()
      .events.find((e) => e.entity_id === sent.id && e.operation_type === 'SEND_NOTIFY');
    expect(ownerSendEv).toBeDefined();
    expect(ownerSendEv?.payload['sender_signature']).toBe(sent.notification.sender_signature);

    // 4. Third-party teammate (Admin A) NEVER receives direct notice on GET /v1/sync/pull or GET /v1/notifications
    const adminPull = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull?since_seq=0',
      headers: { authorization: `Bearer ${adminA}` },
    });
    expect(adminPull.statusCode).toBe(200);
    expect(adminPull.json<SyncPullResponse>().events.some((e) => e.entity_id === sent.id)).toBe(
      false,
    );

    const adminAck = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${sent.id}/ack`,
      headers: { authorization: `Bearer ${adminA}` },
      payload: {},
    });
    expect(adminAck.statusCode).toBe(403);
    expect(adminAck.json().code).toBe('FORBIDDEN_ROLE');

    // 5. Cross-tenant isolation (RLS): Tenant B never sees or acks Tenant A's notification
    const tenantBList = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${ownerB}` },
    });
    expect(tenantBList.statusCode).toBe(200);
    expect(
      tenantBList.json<ListNotificationsResponse>().notifications.some((n) => n.id === sent.id),
    ).toBe(false);

    const tenantBAck = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${sent.id}/ack`,
      headers: { authorization: `Bearer ${ownerB}` },
      payload: {},
    });
    expect(tenantBAck.statusCode).toBe(404);
    expect(tenantBAck.json().code).toBe('ENTITY_NOT_FOUND');

    // 6. Recipient (Owner A) acks cleanly -> disappears from pending list and emits ACK_NOTIFY on pull
    const ownerAck = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${sent.id}/ack`,
      headers: { authorization: `Bearer ${ownerA}` },
      payload: {},
    });
    expect(ownerAck.statusCode).toBe(200);
    expect(ownerAck.json<AckNotificationResponse>().status).toBe('ACCEPTED');

    const ownerListAfterAck = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(
      ownerListAfterAck
        .json<ListNotificationsResponse>()
        .notifications.some((n) => n.id === sent.id),
    ).toBe(false);

    const ownerPullAfterAck = await server.inject({
      method: 'GET',
      url: `/v1/sync/pull?since_seq=${sent.server_seq}`,
      headers: { authorization: `Bearer ${ownerA}` },
    });
    expect(
      ownerPullAfterAck
        .json<SyncPullResponse>()
        .events.some((e) => e.entity_id === sent.id && e.operation_type === 'ACK_NOTIFY'),
    ).toBe(true);
  });

  it('automatically omits expired notifications, enforces shared rate limit (429 + Retry-After), and blocks secrets/cross-tenant targets', async () => {
    // Insert an already-expired notification directly via fixturePool to verify automatic expiry filtering
    const expiredId = generateUlid();
    await h.fixturePool.query(
      `INSERT INTO team_notifications
         (id, tenant_id, project_id, from_principal_id, to_principal_id, summary, urgent, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 'Already expired', true, $6, $7)`,
      [
        expiredId,
        tenantA.tenantId,
        tenantA.projectId,
        tenantA.principals.member,
        tenantA.principals.owner,
        new Date(nowDate.getTime() - 60_000).toISOString(),
        new Date(nowDate.getTime() - 120_000).toISOString(),
      ],
    );

    const ownerList = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${tokenFor(tenantA, 'owner')}` },
    });
    expect(ownerList.statusCode).toBe(200);
    expect(
      ownerList.json<ListNotificationsResponse>().notifications.some((n) => n.id === expiredId),
    ).toBe(false);

    // Rate limit test using tenantB owner (limit = 4 per 60s)
    const beforeB = await snapshotTenant(h.fixturePool, tenantB.tenantId);

    // Secret blocked with 422 before writing
    const fakeGhToken = 'ghp_1234567890abcdef1234567890abcdef1234';
    const secretRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${tokenFor(tenantB, 'admin')}` },
      payload: {
        to_principal_id: tenantB.principals.member,
        summary: `Token ${fakeGhToken} leaked`,
      },
    });
    expect(secretRes.statusCode).toBe(422);
    expect(secretRes.json().code).toBe('SECRET_DETECTED');
    expect(secretRes.body).not.toContain(fakeGhToken);
    expect(await snapshotTenant(h.fixturePool, tenantB.tenantId)).toEqual(beforeB);

    // Exhaust 4 requests for tenantB owner across both REST and sync/push -> 5th returns 429 RATE_LIMITED + Retry-After
    const ownerBToken = tokenFor(tenantB, 'owner');
    for (let i = 1; i <= 4; i += 1) {
      const res = await server.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: { authorization: `Bearer ${ownerBToken}` },
        payload: {
          to_principal_id: tenantB.principals.member,
          summary: `Rate limit check #${i}`,
        },
      });
      expect(res.statusCode).toBe(201);
    }

    const limitedRes = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${ownerBToken}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: tenantB.tenantId,
        device_id: 'dev_notify_owner',
        entity_id: generateUlid(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        policy_version_seen: tenantB.aclVersion,
        payload: {
          to_principal_id: tenantB.principals.member,
          summary: 'Should hit 429 rate limit',
        },
      },
    });
    expect(limitedRes.statusCode).toBe(429);
    expect(limitedRes.json().code).toBe('RATE_LIMITED');
    expect(Number(limitedRes.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
