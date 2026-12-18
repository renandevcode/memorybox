import {
  generateUlid,
  verifyNotificationSignature,
  type ListNotificationsResponse,
  type SendNotificationResponse,
} from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSyncHubServer,
  signSessionToken,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM, TEST_LEASE_PUBLIC_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const BASE_NOW = new Date('2026-12-18T15:00:00.000Z');

interface StoredNotifyRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  from_principal_id: string;
  to_principal_id: string;
  summary: string;
  ref_memory_id: string | null;
  urgent: boolean;
  acked_at: string | null;
  expires_at: string;
  created_at: string;
  sender_signature: string | null;
}

interface FakeNotifyPoolOptions {
  readonly memberships: Readonly<
    Record<string, { role: string; revoked_at: Date | null; acl_version: string }>
  >;
  readonly initialNotifications?: readonly StoredNotifyRow[];
}

function createFakeNotifyPool(
  options: FakeNotifyPoolOptions,
): PgPoolLike & { sql: string[]; notifications: Map<string, StoredNotifyRow> } {
  const sql: string[] = [];
  const notifications = new Map<string, StoredNotifyRow>();
  for (const row of options.initialNotifications ?? []) {
    notifications.set(row.id, { ...row });
  }
  let seq = 100;
  let currentPrincipal = '';

  const query = async <Row extends object = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult<Row>> => {
    const trimmed = text.trim();
    sql.push(trimmed);

    if (trimmed.includes("set_config('app.principal_id'")) {
      currentPrincipal = String(params?.[1] ?? params?.[0] ?? '');
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('FROM memberships') && trimmed.includes('JOIN tenants')) {
      const m = options.memberships[currentPrincipal];
      return m !== undefined
        ? { rows: [m as unknown as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT 1 AS ok') && trimmed.includes('FROM memberships')) {
      const target = String(params?.[0] ?? '');
      const m = options.memberships[target];
      return m !== undefined && m.revoked_at === null
        ? { rows: [{ ok: 1 } as unknown as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('FROM memory_events') && trimmed.includes('operation_id = $1')) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('FROM team_notifications') && trimmed.includes('FOR UPDATE')) {
      const id = String(params?.[0] ?? '');
      const row = notifications.get(id);
      return row !== undefined
        ? { rows: [row as unknown as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('INSERT INTO team_notifications')) {
      const row: StoredNotifyRow = {
        id: String(params?.[0]),
        tenant_id: String(params?.[1]),
        project_id: (params?.[2] as string | null) ?? null,
        from_principal_id: String(params?.[3]),
        to_principal_id: String(params?.[4]),
        summary: String(params?.[5]),
        ref_memory_id: (params?.[6] as string | null) ?? null,
        urgent: Boolean(params?.[7]),
        acked_at: null,
        expires_at: String(params?.[8]),
        created_at: String(params?.[9]),
        sender_signature: (params?.[10] as string | null) ?? null,
      };
      notifications.set(row.id, row);
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith('UPDATE team_notifications')) {
      const id = String(params?.[0]);
      const ackedAt = String(params?.[1]);
      const existing = notifications.get(id);
      if (existing !== undefined) {
        existing.acked_at = ackedAt;
      }
      return { rows: [], rowCount: existing !== undefined ? 1 : 0 };
    }
    if (trimmed.startsWith('INSERT INTO memory_events')) {
      seq += 1;
      return { rows: [{ server_seq: String(seq) } as unknown as Row], rowCount: 1 };
    }
    if (trimmed.includes('FROM team_notifications') && trimmed.includes('AND id = $1')) {
      const id = String(params?.[0]);
      const row = notifications.get(id);
      return row !== undefined
        ? { rows: [row as unknown as Row], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (trimmed.includes('FROM team_notifications') && trimmed.includes('to_principal_id = $1')) {
      const target = String(params?.[0]);
      const excludeAcked = trimmed.includes('acked_at IS NULL');
      const excludeExpired = trimmed.includes('expires_at >');
      const nowCutoff = excludeExpired ? String(params?.[1]) : '';
      const rows = [...notifications.values()].filter((row) => {
        if (row.to_principal_id !== target) return false;
        if (excludeAcked && row.acked_at !== null) return false;
        if (excludeExpired && row.expires_at <= nowCutoff) return false;
        return true;
      });
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    sql,
    notifications,
    query,
    async connect(): Promise<PgPoolClientLike> {
      return { query, release: () => undefined };
    },
    async end(): Promise<void> {},
  };
}

function makeToken(
  overrides: Partial<{ sub: string; tid: string; did: string; acl_v: number }> = {},
  now = BASE_NOW,
): string {
  return signSessionToken(
    { sub: 'usr_alice', tid: 'ten_a', did: 'dev_1', acl_v: 1, ...overrides },
    TEST_SESSION_SECRET,
    { now },
  );
}

let app: FastifyInstance | undefined;

function build(
  pool: PgPoolLike,
  opts: { now?: () => Date; maxRequests?: number; windowMs?: number } = {},
): FastifyInstance {
  app = createSyncHubServer({
    pool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
    now: opts.now ?? (() => BASE_NOW),
    notifyRateLimit:
      opts.maxRequests !== undefined || opts.windowMs !== undefined
        ? {
            maxRequests: opts.maxRequests ?? 20,
            windowMs: opts.windowMs ?? 60_000,
          }
        : undefined,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('/v1/notifications HTTP route unit tests (no database)', () => {
  it('enforces Bearer auth, rejects spoofed from_principal_id, and blocks secrets without touching DB', async () => {
    const pool = createFakeNotifyPool({
      memberships: {
        usr_alice: { role: 'member', revoked_at: null, acl_version: '1' },
        usr_bob: { role: 'member', revoked_at: null, acl_version: '1' },
      },
    });
    const server = build(pool);

    const noAuth = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: { to_principal_id: 'usr_bob', summary: 'Hello' },
    });
    expect(noAuth.statusCode).toBe(401);
    expect(pool.sql).toHaveLength(0);

    const spoofed = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: {
        to_principal_id: 'usr_bob',
        from_principal_id: 'usr_owner',
        summary: 'Spoof attempt',
      },
    });
    expect(spoofed.statusCode).toBe(400);
    expect(spoofed.json().code).toBe('INVALID_REQUEST');
    expect(pool.sql).toHaveLength(0);

    const bidiRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: {
        to_principal_id: 'usr_bob',
        summary: 'Suspicious \u202Ebidi payload',
      },
    });
    expect(bidiRes.statusCode).toBe(400);

    const fakeAwsKey = 'AKIAIOSFODNN7EXAMPLE';
    const secretRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: {
        to_principal_id: 'usr_bob',
        summary: `Use ${fakeAwsKey} on staging`,
      },
    });
    expect(secretRes.statusCode).toBe(422);
    expect(secretRes.json().code).toBe('SECRET_DETECTED');
    expect(secretRes.body).not.toContain(fakeAwsKey);
    expect(pool.notifications.size).toBe(0);
  });

  it('signs sender provenance with Ed25519, forces from_principal_id from JWT, and filters expired notices', async () => {
    const expiredId = generateUlid();
    const pool = createFakeNotifyPool({
      memberships: {
        usr_alice: { role: 'member', revoked_at: null, acl_version: '1' },
        usr_bob: { role: 'member', revoked_at: null, acl_version: '1' },
      },
      initialNotifications: [
        {
          id: expiredId,
          tenant_id: 'ten_a',
          project_id: null,
          from_principal_id: 'usr_alice',
          to_principal_id: 'usr_bob',
          summary: 'Expired notice',
          ref_memory_id: null,
          urgent: false,
          acked_at: null,
          expires_at: '2026-12-18T14:59:59.000Z',
          created_at: '2026-12-10T10:00:00.000Z',
          sender_signature: null,
        },
      ],
    });
    const server = build(pool);

    const sent = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_alice' })}` },
      payload: {
        to_principal_id: 'usr_bob',
        summary: 'Line 1\n```code```\nLine 2',
        urgent: true,
        ttl_hours: 24,
      },
    });
    expect(sent.statusCode).toBe(201);
    const body = sent.json<SendNotificationResponse>();
    expect(body.notification.from_principal_id).toBe('usr_alice');
    expect(body.notification.to_principal_id).toBe('usr_bob');
    expect(body.notification.summary).toBe("Line 1 '''code''' Line 2");
    expect(body.notification.sender_signature).toBeTruthy();

    // Verify cryptographic Ed25519 sender attestation offline
    expect(
      verifyNotificationSignature(
        {
          id: body.notification.id,
          tenant_id: body.notification.tenant_id,
          project_id: body.notification.project_id,
          from_principal_id: body.notification.from_principal_id,
          to_principal_id: body.notification.to_principal_id,
          summary: body.notification.summary,
          ref_memory_id: body.notification.ref_memory_id,
          urgent: body.notification.urgent,
          created_at: body.notification.created_at,
          expires_at: body.notification.expires_at,
        },
        body.notification.sender_signature,
        TEST_LEASE_PUBLIC_KEY_PEM,
      ),
    ).toBe(true);

    // Bob lists pending notifications: gets active one, NEVER expired one
    const listRes = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_bob' })}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json<ListNotificationsResponse>();
    expect(listed.notifications.map((n) => n.id)).toEqual([body.id]);

    // Non-recipient (Alice) cannot ack Bob's notification
    const wrongAck = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${body.id}/ack`,
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_alice' })}` },
      payload: {},
    });
    expect(wrongAck.statusCode).toBe(403);
    expect(wrongAck.json().code).toBe('FORBIDDEN_ROLE');

    // Recipient (Bob) acks cleanly and it vanishes from pending list
    const bobAck = await server.inject({
      method: 'POST',
      url: `/v1/notifications/${body.id}/ack`,
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_bob' })}` },
      payload: {},
    });
    expect(bobAck.statusCode).toBe(200);

    const listAfterAck = await server.inject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_bob' })}` },
    });
    expect(listAfterAck.json<ListNotificationsResponse>().notifications).toEqual([]);
  });

  it('enforces shared per-(tenant, principal) rate limit across /v1/notifications and /v1/sync/push even with rotated device_id', async () => {
    let clockMs = BASE_NOW.getTime();
    const pool = createFakeNotifyPool({
      memberships: {
        usr_alice: { role: 'member', revoked_at: null, acl_version: '1' },
        usr_bob: { role: 'member', revoked_at: null, acl_version: '1' },
      },
    });
    const server = build(pool, {
      now: () => new Date(clockMs),
      maxRequests: 2,
      windowMs: 60_000,
    });

    // 1st request via POST /v1/notifications (dev_1)
    const r1 = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ did: 'dev_1' }, new Date(clockMs))}` },
      payload: { to_principal_id: 'usr_bob', summary: 'Notice 1' },
    });
    expect(r1.statusCode).toBe(201);

    // 2nd request via POST /v1/sync/push SEND_NOTIFY with DIFFERENT device_id (dev_2)
    const r2 = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken({ did: 'dev_2' }, new Date(clockMs))}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: 'ten_a',
        device_id: 'dev_2',
        entity_id: generateUlid(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        policy_version_seen: 1,
        payload: { to_principal_id: 'usr_bob', summary: 'Notice 2' },
      },
    });
    expect(r2.statusCode).toBe(200);

    // 3rd request (even with dev_3) hits 429 RATE_LIMITED + Retry-After
    const r3 = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ did: 'dev_3' }, new Date(clockMs))}` },
      payload: { to_principal_id: 'usr_bob', summary: 'Notice 3' },
    });
    expect(r3.statusCode).toBe(429);
    expect(r3.json().code).toBe('RATE_LIMITED');
    expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);

    // After sliding window passes, allowed again
    clockMs += 61_000;
    const r4 = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ did: 'dev_3' }, new Date(clockMs))}` },
      payload: { to_principal_id: 'usr_bob', summary: 'Notice 4 after window' },
    });
    expect(r4.statusCode).toBe(201);
  });

  it('blocks viewer and revoked member from sending notifications', async () => {
    const pool = createFakeNotifyPool({
      memberships: {
        usr_viewer: { role: 'viewer', revoked_at: null, acl_version: '1' },
        usr_revoked: { role: 'member', revoked_at: BASE_NOW, acl_version: '1' },
        usr_bob: { role: 'member', revoked_at: null, acl_version: '1' },
      },
    });
    const server = build(pool);

    const viewerRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_viewer' })}` },
      payload: { to_principal_id: 'usr_bob', summary: 'Viewer attempt' },
    });
    expect(viewerRes.statusCode).toBe(403);
    expect(viewerRes.json().code).toBe('FORBIDDEN_ROLE');

    const revokedRes = await server.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${makeToken({ sub: 'usr_revoked' })}` },
      payload: { to_principal_id: 'usr_bob', summary: 'Revoked attempt' },
    });
    expect(revokedRes.statusCode).toBe(403);
    expect(revokedRes.json().code).toBe('UNAUTHORIZED_REVOKED');
  });
});
