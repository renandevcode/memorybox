import {
  LEASE_TTL_MS,
  generateUlid,
  verifyLeaseSignature,
  type SyncPullResponse,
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

const NOW = new Date('2026-12-18T12:00:00.000Z');

interface FakeMembership {
  role: string;
  revoked_at: Date | null;
  acl_version: string;
}

interface FakePoolOptions {
  readonly membership: FakeMembership | null;
  readonly pullRows?: readonly Record<string, unknown>[];
  readonly failOnEvents?: boolean;
}

function createFakePool(options: FakePoolOptions): PgPoolLike & { sql: string[] } {
  const sql: string[] = [];
  const query = async <Row extends object = Record<string, unknown>>(
    text: string,
  ): Promise<PgQueryResult<Row>> => {
    const trimmed = text.trim();
    sql.push(trimmed);
    if (trimmed.includes('FROM memberships') && options.membership !== null) {
      return { rows: [options.membership as unknown as Row], rowCount: 1 };
    }
    if (trimmed.includes('FROM memory_events')) {
      if (options.failOnEvents) {
        throw new Error('pg failure: Key (tenant_id, project_id)=(ten_b, prj_leak) missing');
      }
      const rows = (options.pullRows ?? []) as unknown as Row[];
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    sql,
    query,
    async connect(): Promise<PgPoolClientLike> {
      return { query, release: () => undefined };
    },
    async end(): Promise<void> {},
  };
}

function makeToken(
  overrides: Partial<{ sub: string; tid: string; did: string; acl_v: number }> = {},
): string {
  return signSessionToken(
    { sub: 'usr_alice', tid: 'ten_a', did: 'dev_1', acl_v: 1, ...overrides },
    TEST_SESSION_SECRET,
    { now: NOW },
  );
}

function makeProposeEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation_id: generateUlid(),
    tenant_id: 'ten_a',
    device_id: 'dev_1',
    entity_id: generateUlid(),
    expected_version: 0,
    operation_type: 'PROPOSE_ITEM',
    policy_version_seen: 1,
    payload: {
      scope: 'project',
      project_id: 'prj_1',
      epistemic_type: 'decision',
      origin: 'agent',
      title: 'Use Postgres RLS',
      summary: 'Enforce tenant isolation in database',
      body_md: 'Every query runs inside withTenantTx.',
      source_ref: 'session:1',
    },
    ...overrides,
  };
}

let app: FastifyInstance | undefined;

function build(pool: PgPoolLike): FastifyInstance {
  app = createSyncHubServer({
    pool,
    roleName: 'memorybox_app',
    sessionSecret: TEST_SESSION_SECRET,
    leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
    logLevel: 'silent',
    now: () => NOW,
  });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('Sync HTTP routes unit tests (no database)', () => {
  it('rejects unauthenticated push/pull before touching the DB', async () => {
    const pool = createFakePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);

    const pushRes = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      payload: makeProposeEnvelope(),
    });
    expect(pushRes.statusCode).toBe(401);
    expect(pushRes.json()).toMatchObject({ code: 'TOKEN_MISSING' });

    const pullRes = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull',
    });
    expect(pullRes.statusCode).toBe(401);
    expect(pullRes.json()).toMatchObject({ code: 'TOKEN_MISSING' });
    expect(pool.sql).toEqual([]);
  });

  it('rejects TENANT_MISMATCH and DEVICE_MISMATCH on push without touching DB', async () => {
    const pool = createFakePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);

    const tenantMismatch = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope({ tenant_id: 'ten_b' }),
    });
    expect(tenantMismatch.statusCode).toBe(403);
    expect(tenantMismatch.json()).toMatchObject({ code: 'TENANT_MISMATCH' });

    const deviceMismatch = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope({ device_id: 'dev_spoofed' }),
    });
    expect(deviceMismatch.statusCode).toBe(403);
    expect(deviceMismatch.json()).toMatchObject({ code: 'DEVICE_MISMATCH' });
    expect(pool.sql).toEqual([]);
  });

  it('rejects invalid push envelopes and out-of-bounds pull query params with 400', async () => {
    const pool = createFakePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);

    const badPush = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope({
        payload: {
          scope: 'personal',
          project_id: null,
          epistemic_type: 'gotcha',
          origin: 'human',
          title: 'Private',
          summary: 'Private',
          body_md: 'Must never sync',
          source_ref: 'cli:1',
        },
      }),
    });
    expect(badPush.statusCode).toBe(400);
    expect(badPush.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    const badPull = await server.inject({
      method: 'GET',
      url: '/v1/sync/pull?limit=501',
      headers: { authorization: `Bearer ${makeToken()}` },
    });
    expect(badPull.statusCode).toBe(400);
    expect(badPull.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    expect(pool.sql).toEqual([]);
  });

  it('rejects viewer push with 403 FORBIDDEN_ROLE and revoked push/pull with UNAUTHORIZED_REVOKED / LEASE_REVOKED', async () => {
    const viewerPool = createFakePool({
      membership: { role: 'viewer', revoked_at: null, acl_version: '1' },
    });
    const viewerPush = await build(viewerPool).inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope(),
    });
    expect(viewerPush.statusCode).toBe(403);
    expect(viewerPush.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });
    expect(viewerPool.sql.at(-1)).toBe('ROLLBACK');
    await app?.close();

    const revokedPool = createFakePool({
      membership: { role: 'admin', revoked_at: NOW, acl_version: '1' },
    });
    const revokedServer = build(revokedPool);

    const revokedPush = await revokedServer.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope(),
    });
    expect(revokedPush.statusCode).toBe(403);
    expect(revokedPush.json()).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });

    const revokedPull = await revokedServer.inject({
      method: 'GET',
      url: '/v1/sync/pull',
      headers: { authorization: `Bearer ${makeToken()}` },
    });
    expect(revokedPull.statusCode).toBe(403);
    expect(revokedPull.json()).toEqual({
      code: 'LEASE_REVOKED',
      message: 'Membership has been revoked.',
    });
    expect(revokedPull.body).not.toContain('signature');
  });

  it('blocks secrets server-side with 422 SECRET_DETECTED and never echoes raw credential material', async () => {
    const pool = createFakePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const fakeGhToken = ['ghp_', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8'].join('');

    const itemRes = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: makeProposeEnvelope({
        payload: {
          scope: 'org',
          project_id: null,
          epistemic_type: 'gotcha',
          origin: 'agent',
          title: 'Cred leak attempt',
          summary: 'Contains AWS key',
          body_md: `Do not hardcode ${fakeAwsKey} in config`,
          source_ref: 'session:1',
        },
      }),
    });
    expect(itemRes.statusCode).toBe(422);
    expect(itemRes.json()).toMatchObject({
      code: 'SECRET_DETECTED',
      findings: [expect.objectContaining({ rule: 'aws_access_key_id', field: 'body_md' })],
    });
    expect(itemRes.body).not.toContain(fakeAwsKey);
    expect(pool.sql.at(-1)).toBe('ROLLBACK');

    const notifyRes = await server.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${makeToken()}` },
      payload: {
        operation_id: generateUlid(),
        tenant_id: 'ten_a',
        device_id: 'dev_1',
        entity_id: generateUlid(),
        expected_version: 0,
        operation_type: 'SEND_NOTIFY',
        policy_version_seen: 1,
        payload: {
          to_principal_id: 'usr_bob',
          summary: `Use token ${fakeGhToken} to deploy`,
        },
      },
    });
    expect(notifyRes.statusCode).toBe(422);
    expect(notifyRes.json()).toMatchObject({
      code: 'SECRET_DETECTED',
      findings: [expect.objectContaining({ rule: 'github_token', field: 'summary' })],
    });
    expect(notifyRes.body).not.toContain(fakeGhToken);
  });

  it('GET /v1/sync/pull returns paginated events and a cryptographically valid 7-day Ed25519 lease', async () => {
    const ev1 = {
      server_seq: '10',
      operation_id: generateUlid(),
      tenant_id: 'ten_a',
      project_id: 'prj_1',
      entity_id: generateUlid(),
      actor_id: 'usr_alice',
      device_id: 'dev_1',
      operation_type: 'PROPOSE_ITEM',
      expected_version: 0,
      resulting_version: 1,
      payload_json: { title: 'Decision 1' },
      provenance_json: { author_id: 'usr_alice' },
      created_at: NOW,
    };
    const ev2 = { ...ev1, server_seq: '11', operation_id: generateUlid() };
    const pool = createFakePool({
      membership: { role: 'viewer', revoked_at: null, acl_version: '2' },
      pullRows: [ev1, ev2],
    });

    const res = await build(pool).inject({
      method: 'GET',
      url: '/v1/sync/pull?since_seq=5&limit=1&acl_version=2',
      headers: { authorization: `Bearer ${makeToken({ acl_v: 2 })}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<SyncPullResponse>();
    expect(body.events).toHaveLength(1);
    expect(body.events[0]?.server_seq).toBe(10);
    expect(body.next_cursor).toBe(10);
    expect(body.has_more).toBe(true);
    expect(body.acl_version).toBe(2);
    expect(body.lease.tenant_id).toBe('ten_a');
    expect(body.lease.user_id).toBe('usr_alice');
    expect(body.lease.device_id).toBe('dev_1');
    expect(body.lease.acl_version).toBe(2);
    expect(Date.parse(body.lease.expires_at) - Date.parse(body.lease.issued_at)).toBe(LEASE_TTL_MS);
    expect(verifyLeaseSignature(body.lease, TEST_LEASE_PUBLIC_KEY_PEM)).toBe(true);
    expect(pool.sql[0]).toBe('BEGIN READ ONLY');
  });

  it('sanitizes unexpected database failures on sync endpoints', async () => {
    const pool = createFakePool({
      membership: { role: 'member', revoked_at: null, acl_version: '1' },
      failOnEvents: true,
    });
    const res = await build(pool).inject({
      method: 'GET',
      url: '/v1/sync/pull',
      headers: { authorization: `Bearer ${makeToken()}` },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('prj_leak');
    expect(res.json()).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  });
});
