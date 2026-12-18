import { type TeamSummaryResponse } from '@memorybox/core';
import { describe, expect, it } from 'vitest';
import {
  createSyncHubServer,
  signSessionToken,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const FIXED_NOW = new Date('2026-12-18T15:00:00.000Z');

function createSummaryMockPool(options: { revoked?: boolean } = {}): PgPoolLike {
  const client: PgPoolClientLike = {
    async query<Row extends object = Record<string, unknown>>(
      text: string,
    ): Promise<PgQueryResult<Row>> {
      const sql = text.trim();
      if (
        sql === 'BEGIN' ||
        sql.startsWith('BEGIN ') ||
        sql === 'COMMIT' ||
        sql === 'ROLLBACK' ||
        sql.startsWith('SELECT set_config')
      ) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes('FROM memberships')) {
        return {
          rows: [
            {
              role: 'member',
              revoked_at: options.revoked === true ? new Date('2026-12-17T00:00:00.000Z') : null,
              acl_version: '1',
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('GROUP BY operation_type')) {
        return {
          rows: [
            { operation_type: 'PROPOSE_ITEM', cnt: 2 },
            { operation_type: 'APPROVE_ITEM', cnt: 1 },
          ] as unknown as Row[],
          rowCount: 2,
        };
      }

      if (sql.includes('FROM memory_events')) {
        return {
          rows: [
            {
              server_seq: '10',
              operation_id: '01JFA9X2K8M4P9Q3R7S5T1V2W3',
              operation_type: 'APPROVE_ITEM',
              entity_id: '01JFA9X2K8M4P9Q3R7S5T1V2W4',
              project_id: 'proj_api',
              actor_id: 'usr_admin',
              expected_version: 1,
              resulting_version: 2,
              payload_json: {
                title: 'Adopt strict RLS',
                epistemic_type: 'decision',
                lifecycle: 'active',
                body_md: 'RAW BODY MUST NEVER LEAK IN LEDGER EVENT',
                commit_sha: 'abcdef1234567',
                reason: 'Verified in CI',
              },
              created_at: '2026-12-12T10:00:00.000Z',
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      if (sql.includes('FROM memory_items')) {
        return {
          rows: [
            {
              id: '01JFA9X2K8M4P9Q3R7S5T1V2W4',
              scope: 'project',
              project_id: 'proj_api',
              epistemic_type: 'decision',
              lifecycle: 'active',
              origin: 'agent',
              title: 'Adopt strict RLS',
              summary: 'All tables enforce tenant isolation via RLS.',
              commit_sha: 'abcdef1234567',
              related_paths: ['packages/sync-hub/migrations/0002_rls_and_grants.sql'],
              valid_from: '2026-12-11T10:00:00.000Z',
              updated_at: '2026-12-12T10:00:00.000Z',
              approved_at: '2026-12-12T10:00:00.000Z',
              approved_by: 'usr_admin',
            } as unknown as Row,
          ],
          rowCount: 1,
        };
      }

      return { rows: [], rowCount: 0 };
    },
    release(): void {},
  };

  return {
    async query<Row extends object = Record<string, unknown>>(): Promise<PgQueryResult<Row>> {
      return { rows: [], rowCount: 0 };
    },
    async connect(): Promise<PgPoolClientLike> {
      return client;
    },
    async end(): Promise<void> {},
  };
}

describe('GET /v1/summary routes (unit)', () => {
  it('requires authentication, validates since/until query params, and returns sanitized factual summary', async () => {
    const server = createSyncHubServer({
      pool: createSummaryMockPool(),
      roleName: 'memorybox_app',
      sessionSecret: TEST_SESSION_SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
      logLevel: 'silent',
      now: () => FIXED_NOW,
    });

    const token = signSessionToken(
      { sub: 'usr_member', tid: 'tnt_acme', did: 'dev_1', acl_v: 1 },
      TEST_SESSION_SECRET,
      { now: FIXED_NOW },
    );

    try {
      const noAuth = await server.inject({ method: 'GET', url: '/v1/summary?since=14d' });
      expect(noAuth.statusCode).toBe(401);

      const missingSince = await server.inject({
        method: 'GET',
        url: '/v1/summary',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(missingSince.statusCode).toBe(400);

      const badSince = await server.inject({
        method: 'GET',
        url: '/v1/summary?since=2026-02-31',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(badSince.statusCode).toBe(400);

      const okRes = await server.inject({
        method: 'GET',
        url: '/v1/summary?since=14d&project_id=proj_api',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json<TeamSummaryResponse>();
      expect(body.tenant_id).toBe('tnt_acme');
      expect(body.project_id).toBe('proj_api');
      expect(body.since).toBe('2026-12-04T15:00:00.000Z');
      expect(body.until).toBe('2026-12-18T15:00:00.000Z');
      expect(body.ledger_counts.PROPOSE_ITEM).toBe(2);
      expect(body.ledger_counts.APPROVE_ITEM).toBe(1);
      expect(body.ledger_counts.total).toBe(3);
      expect(body.approved_items).toHaveLength(1);
      expect(body.approved_items[0]?.title).toBe('Adopt strict RLS');
      expect(JSON.stringify(body)).not.toContain('RAW BODY MUST NEVER LEAK');
    } finally {
      await server.close();
    }
  });

  it('denies revoked member with 403 LEASE_REVOKED', async () => {
    const server = createSyncHubServer({
      pool: createSummaryMockPool({ revoked: true }),
      roleName: 'memorybox_app',
      sessionSecret: TEST_SESSION_SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
      logLevel: 'silent',
      now: () => FIXED_NOW,
    });

    const token = signSessionToken(
      { sub: 'usr_revoked', tid: 'tnt_acme', did: 'dev_1', acl_v: 1 },
      TEST_SESSION_SECRET,
      { now: FIXED_NOW },
    );

    try {
      const res = await server.inject({
        method: 'GET',
        url: '/v1/summary?since=7d',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'LEASE_REVOKED' });
    } finally {
      await server.close();
    }
  });
});
