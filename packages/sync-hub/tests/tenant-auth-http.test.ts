import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createSyncHubServer,
  signSessionToken,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const NOW = new Date('2026-12-18T12:00:00.000Z');

interface FakeMembership {
  role: string;
  revoked_at: Date | null;
  acl_version: string;
}

/** Records every SQL statement; answers the membership query with `membership`. */
function createFakePool(membership: FakeMembership | null): PgPoolLike & { sql: string[] } {
  const sql: string[] = [];
  const query = async <Row extends object = Record<string, unknown>>(
    text: string,
  ): Promise<PgQueryResult<Row>> => {
    sql.push(text.trim());
    if (text.includes('FROM memberships') && membership !== null) {
      return { rows: [membership as unknown as Row], rowCount: 1 };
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

function token(
  overrides: Partial<{ sub: string; tid: string; did: string; acl_v: number }> = {},
  secret = TEST_SESSION_SECRET,
  now = NOW,
): string {
  return signSessionToken(
    { sub: 'usr_alice', tid: 'ten_a', did: 'dev_1', acl_v: 1, ...overrides },
    secret,
    { now },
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

describe('tenant auth guard over HTTP (no database)', () => {
  it('GET /v1/auth/me returns the session derived from token + membership inside a READ ONLY tenant tx', async () => {
    const pool = createFakePool({ role: 'member', revoked_at: null, acl_version: '1' });
    const res = await build(pool).inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${token()}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      tenant_id: 'ten_a',
      principal_id: 'usr_alice',
      device_id: 'dev_1',
      role: 'member',
      acl_version: 1,
      token_expires_at: '2026-12-18T12:15:00.000Z',
    });
    expect(pool.sql[0]).toBe('BEGIN READ ONLY');
    expect(pool.sql[1]).toContain("set_config('app.tenant_id', $1, true)");
    expect(pool.sql.at(-1)).toBe('COMMIT');
  });

  it.each([
    ['missing header', undefined, 401, 'TOKEN_MISSING'],
    ['non-bearer scheme', 'Basic dXNlcjpwdw==', 401, 'TOKEN_INVALID'],
    ['garbage token', 'Bearer not-a-jwt', 401, 'TOKEN_INVALID'],
    [
      'forged signature',
      `Bearer ${token({}, 'attacker-secret-0123456789abcdef-0123456789')}`,
      401,
      'TOKEN_INVALID',
    ],
    [
      'expired token',
      `Bearer ${token({}, TEST_SESSION_SECRET, new Date(NOW.getTime() - 16 * 60_000))}`,
      401,
      'TOKEN_EXPIRED',
    ],
  ])('rejects %s before touching the database', async (_label, authorization, status, code) => {
    const pool = createFakePool({ role: 'owner', revoked_at: null, acl_version: '1' });
    const res = await build(pool).inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: authorization === undefined ? {} : { authorization },
    });
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ code, message: expect.any(String) });
    expect(pool.sql).toEqual([]);
  });

  it('rejects any attempt to force another tenant via header, query or body (403 TENANT_MISMATCH)', async () => {
    const pool = createFakePool({ role: 'owner', revoked_at: null, acl_version: '1' });
    const server = build(pool);
    const auth = `Bearer ${token()}`;

    const viaHeader = await server.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: auth, 'x-tenant-id': 'ten_b' },
    });
    const viaQuery = await server.inject({
      method: 'GET',
      url: '/v1/auth/me?tenant_id=ten_b',
      headers: { authorization: auth },
    });
    const viaBody = await server.inject({
      method: 'POST',
      url: '/v1/auth/authorize',
      headers: { authorization: auth },
      payload: { action: 'PROPOSE_ITEM', tenant_id: 'ten_b' },
    });
    const viaDuplicatedQuery = await server.inject({
      method: 'GET',
      url: '/v1/auth/me?tenant_id=ten_a&tenant_id=ten_b',
      headers: { authorization: auth },
    });

    for (const res of [viaHeader, viaQuery, viaBody, viaDuplicatedQuery]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'TENANT_MISMATCH' });
    }
    expect(pool.sql).toEqual([]);

    // Restating the same tenant is allowed (parameters may only restrict, never widen).
    const same = await server.inject({
      method: 'GET',
      url: '/v1/auth/me?tenant_id=ten_a',
      headers: { authorization: auth, 'x-tenant-id': 'ten_a' },
    });
    expect(same.statusCode).toBe(200);
  });

  it('maps Policy Engine denials to HTTP codes and rolls the transaction back', async () => {
    const viewer = createFakePool({ role: 'viewer', revoked_at: null, acl_version: '1' });
    const res = await build(viewer).inject({
      method: 'POST',
      url: '/v1/auth/authorize',
      headers: { authorization: `Bearer ${token()}` },
      payload: { action: 'PROPOSE_ITEM' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN_ROLE' });
    expect(viewer.sql.at(-1)).toBe('ROLLBACK');
    expect(viewer.sql).not.toContain('COMMIT');
  });

  it('returns 400 for an unknown action without leaking internals', async () => {
    const pool = createFakePool({ role: 'owner', revoked_at: null, acl_version: '1' });
    const res = await build(pool).inject({
      method: 'POST',
      url: '/v1/auth/authorize',
      headers: { authorization: `Bearer ${token()}` },
      payload: { action: 'DROP_TABLES' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('returns a generic 500 when the database fails, never the raw error', async () => {
    const pool: PgPoolLike = {
      async query(): Promise<never> {
        throw new Error('boom: Key (tenant_id, project_id)=(ten_b, prj_secret) is not present');
      },
      async connect(): Promise<PgPoolClientLike> {
        return {
          async query(): Promise<never> {
            throw new Error('boom: Key (tenant_id, project_id)=(ten_b, prj_secret) is not present');
          },
          release: () => undefined,
        };
      },
      async end(): Promise<void> {},
    };
    const res = await build(pool).inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${token()}` },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('prj_secret');
    expect(res.json()).toEqual({ code: 'INTERNAL_ERROR', message: 'Internal server error.' });
  });
});
