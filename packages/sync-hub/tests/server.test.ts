import { describe, expect, it } from 'vitest';
import {
  createSyncHubServer,
  type PgPoolClientLike,
  type PgPoolLike,
  type PgQueryResult,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

function createHealthPool(mode: 'ok' | 'fail'): PgPoolLike {
  return {
    async query<Row extends object = Record<string, unknown>>(): Promise<PgQueryResult<Row>> {
      if (mode === 'fail') {
        throw new Error(
          'connect ECONNREFUSED postgres://memorybox_app:super_secret@127.0.0.1:5433',
        );
      }
      return {
        rows: [{ ok: 1 } as unknown as Row],
        rowCount: 1,
      };
    },
    async connect(): Promise<PgPoolClientLike> {
      throw new Error('not implemented');
    },
    async end(): Promise<void> {},
  };
}

describe('Sync Hub Fastify routes', () => {
  it('returns 200 on GET /healthz and 200 on GET /readyz when database ping succeeds', async () => {
    const fixedNow = () => new Date('2026-12-18T12:00:00.000Z');
    const app = createSyncHubServer({
      pool: createHealthPool('ok'),
      roleName: 'memorybox_app',
      sessionSecret: TEST_SESSION_SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
      logLevel: 'silent',
      now: fixedNow,
    });

    try {
      const healthRes = await app.inject({ method: 'GET', url: '/healthz' });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json()).toEqual({
        status: 'ok',
        service: 'memorybox-sync-hub',
        timestamp: '2026-12-18T12:00:00.000Z',
      });

      const readyRes = await app.inject({ method: 'GET', url: '/readyz' });
      expect(readyRes.statusCode).toBe(200);
      expect(readyRes.json()).toEqual({
        status: 'ready',
        database: 'ok',
        role: 'memorybox_app',
        timestamp: '2026-12-18T12:00:00.000Z',
      });
    } finally {
      await app.close();
    }
  });

  it('returns 503 on GET /readyz without leaking database URLs or secrets when DB is down', async () => {
    const app = createSyncHubServer({
      pool: createHealthPool('fail'),
      roleName: 'memorybox_app',
      sessionSecret: TEST_SESSION_SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
      logLevel: 'silent',
    });

    try {
      const readyRes = await app.inject({ method: 'GET', url: '/readyz' });
      expect(readyRes.statusCode).toBe(503);
      expect(readyRes.body).not.toContain('super_secret');
      expect(readyRes.body).not.toContain('ECONNREFUSED');
      expect(readyRes.json()).toMatchObject({
        status: 'not_ready',
        database: 'error',
      });
    } finally {
      await app.close();
    }
  });
});
