import { generateUlid, type TeamReviewQueueResponse } from '@memorybox/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSyncHubServer,
  signSessionToken,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const NOW = new Date('2026-12-18T14:00:00.000Z');

interface FakeMembership {
  role: string;
  revoked_at: Date | null;
  acl_version: string;
}

interface FakePoolOptions {
  readonly membership: FakeMembership | null;
  readonly queueRows?: readonly Record<string, unknown>[];
  readonly conflictRows?: readonly Record<string, unknown>[];
  readonly failOnItems?: boolean;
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
    if (trimmed.includes('FROM memory_items')) {
      if (options.failOnItems) {
        throw new Error('pg failure: Key (tenant_id, id)=(ten_b, itm_secret) violated');
      }
      const rows = (options.queueRows ?? []) as unknown as Row[];
      return { rows, rowCount: rows.length };
    }
    if (trimmed.includes('FROM memory_events')) {
      const rows = (options.conflictRows ?? []) as unknown as Row[];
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
    { sub: 'usr_admin', tid: 'ten_a', did: 'dev_admin', acl_v: 1, ...overrides },
    TEST_SESSION_SECRET,
    { now: NOW },
  );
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

describe('Team review HTTP routes unit tests (no database)', () => {
  it('rejects unauthenticated requests before touching the DB', async () => {
    const pool = createFakePool({
      membership: { role: 'admin', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const id = generateUlid();

    const q = await server.inject({ method: 'GET', url: '/v1/review/queue' });
    const a = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/approve`,
      payload: { expected_version: 1 },
    });
    const r = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/reject`,
      payload: { expected_version: 1 },
    });

    expect(q.statusCode).toBe(401);
    expect(a.statusCode).toBe(401);
    expect(r.statusCode).toBe(401);
    expect(pool.sql).toHaveLength(0);
  });

  it('rejects tenant_id mismatch before touching the DB', async () => {
    const pool = createFakePool({
      membership: { role: 'admin', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const token = makeToken({ tid: 'ten_a' });
    const id = generateUlid();

    const q = await server.inject({
      method: 'GET',
      url: '/v1/review/queue?tenant_id=ten_b',
      headers: { authorization: `Bearer ${token}` },
    });
    const a = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/approve`,
      headers: { authorization: `Bearer ${token}` },
      payload: { expected_version: 1, tenant_id: 'ten_b' },
    });

    expect(q.statusCode).toBe(403);
    expect(q.json()).toMatchObject({ code: 'TENANT_MISMATCH' });
    expect(a.statusCode).toBe(403);
    expect(a.json()).toMatchObject({ code: 'TENANT_MISMATCH' });
    expect(pool.sql).toHaveLength(0);
  });

  it('enforces RBAC: member/viewer can read queue, but cannot approve or reject (403 FORBIDDEN_ROLE)', async () => {
    for (const role of ['member', 'viewer'] as const) {
      const pool = createFakePool({
        membership: { role, revoked_at: null, acl_version: '1' },
        queueRows: [],
      });
      const server = build(pool);
      const token = makeToken({ sub: `usr_${role}` });
      const id = generateUlid();

      const queueRes = await server.inject({
        method: 'GET',
        url: '/v1/review/queue',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(queueRes.statusCode).toBe(200);
      expect(queueRes.json<TeamReviewQueueResponse>().items).toEqual([]);

      const approveRes = await server.inject({
        method: 'POST',
        url: `/v1/review/items/${id}/approve`,
        headers: { authorization: `Bearer ${token}` },
        payload: { expected_version: 1 },
      });
      expect(approveRes.statusCode).toBe(403);
      expect(approveRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });

      const resolveRes = await server.inject({
        method: 'POST',
        url: `/v1/review/items/${id}/approve`,
        headers: { authorization: `Bearer ${token}` },
        payload: {
          expected_version: 2,
          resolve_conflict: true,
          resolution_strategy: 'keep_current',
        },
      });
      expect(resolveRes.statusCode).toBe(403);
      expect(resolveRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });

      const rejectRes = await server.inject({
        method: 'POST',
        url: `/v1/review/items/${id}/reject`,
        headers: { authorization: `Bearer ${token}` },
        payload: { expected_version: 1, reason: 'Nope' },
      });
      expect(rejectRes.statusCode).toBe(403);
      expect(rejectRes.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });

      await server.close();
      app = undefined;
    }
  });

  it('denies revoked admin with 403 LEASE_REVOKED on queue and 403 UNAUTHORIZED_REVOKED on approve/reject', async () => {
    const pool = createFakePool({
      membership: { role: 'admin', revoked_at: new Date('2026-12-17T00:00:00Z'), acl_version: '1' },
    });
    const server = build(pool);
    const token = makeToken();
    const id = generateUlid();

    const queueRes = await server.inject({
      method: 'GET',
      url: '/v1/review/queue',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(queueRes.statusCode).toBe(403);
    expect(queueRes.json()).toMatchObject({ code: 'LEASE_REVOKED' });

    const approveRes = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/approve`,
      headers: { authorization: `Bearer ${token}` },
      payload: { expected_version: 1 },
    });
    expect(approveRes.statusCode).toBe(403);
    expect(approveRes.json()).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });

    const rejectRes = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/reject`,
      headers: { authorization: `Bearer ${token}` },
      payload: { expected_version: 1 },
    });
    expect(rejectRes.statusCode).toBe(403);
    expect(rejectRes.json()).toMatchObject({ code: 'UNAUTHORIZED_REVOKED' });
  });

  it('validates approve/reject payloads strictly (missing expected_version or resolution_strategy -> 400)', async () => {
    const pool = createFakePool({
      membership: { role: 'admin', revoked_at: null, acl_version: '1' },
    });
    const server = build(pool);
    const token = makeToken();
    const id = generateUlid();

    const missingVer = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/approve`,
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(missingVer.statusCode).toBe(400);
    expect(missingVer.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    const missingStrategy = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/approve`,
      headers: { authorization: `Bearer ${token}` },
      payload: { expected_version: 2, resolve_conflict: true },
    });
    expect(missingStrategy.statusCode).toBe(400);
    expect(missingStrategy.json()).toMatchObject({ code: 'INVALID_REQUEST' });

    const missingRejectVer = await server.inject({
      method: 'POST',
      url: `/v1/review/items/${id}/reject`,
      headers: { authorization: `Bearer ${token}` },
      payload: { reason: 'Missing version' },
    });
    expect(missingRejectVer.statusCode).toBe(400);
    expect(missingRejectVer.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('returns queue items with attached CONFLICT_CONTESTED history and sanitizes unexpected DB errors', async () => {
    const contestedId = generateUlid();
    const pool = createFakePool({
      membership: { role: 'admin', revoked_at: null, acl_version: '1' },
      queueRows: [
        {
          id: contestedId,
          tenant_id: 'ten_a',
          project_id: 'prj_1',
          scope: 'project',
          epistemic_type: 'decision',
          lifecycle: 'contested',
          origin: 'agent',
          title: 'Use Postgres RLS',
          summary: 'Enforce tenant isolation in database',
          body_md: 'Every query runs inside withTenantTx.',
          valid_from: NOW,
          valid_to: null,
          replaces_id: null,
          related_paths: ['packages/sync-hub/src/db/tenant-tx.ts'],
          commit_sha: null,
          provenance_json: { author_id: 'usr_dev1', source_ref: 'session:1' },
          approved_by: null,
          approved_at: null,
          version: 2,
          content_hash: 'sha256:0000',
          updated_at: NOW,
        },
      ],
      conflictRows: [
        {
          server_seq: '11',
          operation_id: generateUlid(),
          entity_id: contestedId,
          actor_id: 'usr_dev2',
          device_id: 'dev_2',
          expected_version: 0,
          resulting_version: 2,
          payload_json: {
            requested_operation_type: 'PROPOSE_ITEM',
            previous_lifecycle: 'proposed',
            conflict_reason: 'Entity already exists for expected_version=0.',
            incoming_payload: {
              title: 'Alternative decision',
              summary: 'Competing write',
            },
          },
          created_at: NOW,
        },
      ],
    });
    const server = build(pool);
    const token = makeToken();

    const okRes = await server.inject({
      method: 'GET',
      url: '/v1/review/queue?status=contested',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(okRes.statusCode).toBe(200);
    const body = okRes.json<TeamReviewQueueResponse>();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.conflicts).toHaveLength(1);
    expect(body.items[0]?.conflicts[0]).toMatchObject({
      server_seq: 11,
      actor_id: 'usr_dev2',
      incoming_title: 'Alternative decision',
      conflict_reason: 'Entity already exists for expected_version=0.',
    });

    await server.close();
    app = undefined;

    const failPool = createFakePool({
      membership: { role: 'admin', revoked_at: null, acl_version: '1' },
      failOnItems: true,
    });
    const failServer = build(failPool);
    const failRes = await failServer.inject({
      method: 'GET',
      url: '/v1/review/queue',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(failRes.statusCode).toBe(500);
    expect(failRes.body).not.toContain('ten_b');
    expect(failRes.body).not.toContain('itm_secret');
  });
});
