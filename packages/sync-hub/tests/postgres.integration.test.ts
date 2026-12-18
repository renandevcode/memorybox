import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PrivilegedRoleError,
  assertNonPrivilegedRole,
  createPgPool,
  createSyncHubServer,
  parseSyncHubConfig,
  runMigrations,
  startSyncHubServer,
  withTenantTx,
  type PgPoolLike,
} from '../src/index.js';
import { TEST_LEASE_PRIVATE_KEY_BASE64, TEST_LEASE_PRIVATE_KEY_PEM } from './support/lease-key.js';
import { TEST_SESSION_SECRET } from './support/session-secret.js';

const APP_DATABASE_URL = process.env['APP_DATABASE_URL'];
const MIGRATOR_DATABASE_URL = process.env['MIGRATOR_DATABASE_URL'];
const POSTGRES_SUPERUSER_URL = process.env['POSTGRES_SUPERUSER_URL'];
const REQUIRE_POSTGRES_TESTS = process.env['REQUIRE_POSTGRES_TESTS'] === '1';

const hasPostgresEnv = Boolean(APP_DATABASE_URL && MIGRATOR_DATABASE_URL);

if (REQUIRE_POSTGRES_TESTS && !hasPostgresEnv) {
  throw new Error(
    'REQUIRE_POSTGRES_TESTS=1 is set, but APP_DATABASE_URL and MIGRATOR_DATABASE_URL are not both configured.',
  );
}

const describePg = hasPostgresEnv ? describe : describe.skip;

describePg('Sync Hub PostgreSQL 16 integration', () => {
  let migratorPool: PgPoolLike;
  let appPool: PgPoolLike;
  let singleConnAppPool: PgPoolLike;

  beforeAll(async () => {
    migratorPool = createPgPool(MIGRATOR_DATABASE_URL as string, {
      max: 2,
      applicationName: 'memorybox-sync-hub-test-migrator',
    });
    appPool = createPgPool(APP_DATABASE_URL as string, {
      max: 4,
      applicationName: 'memorybox-sync-hub-test-app',
    });
    singleConnAppPool = createPgPool(APP_DATABASE_URL as string, {
      max: 1,
      applicationName: 'memorybox-sync-hub-test-single',
    });
  });

  afterAll(async () => {
    await Promise.all([
      migratorPool?.end().catch(() => undefined),
      appPool?.end().catch(() => undefined),
      singleConnAppPool?.end().catch(() => undefined),
    ]);
  });

  it('applies migrations with memorybox_migrator and is idempotent on re-run', async () => {
    const first = await runMigrations(migratorPool);
    expect(first.total).toBe(5);
    expect(first.applied.length + first.skipped.length).toBe(5);

    const second = await runMigrations(migratorPool);
    expect(second).toEqual({
      applied: [],
      skipped: [
        '0001_initial_schema.sql',
        '0002_rls_and_grants.sql',
        '0003_review_queue_indexes.sql',
        '0004_team_notifications_signature_and_index.sql',
        '0005_summary_events_index.sql',
      ],
      total: 5,
    });
  });

  it('verifies memorybox_app has rolsuper=false and rolbypassrls=false (and rejects superuser)', async () => {
    const role = await assertNonPrivilegedRole(appPool);
    expect(role).toEqual({
      roleName: 'memorybox_app',
      isSuperuser: false,
      bypassesRls: false,
      hasPrivilegedMembership: false,
    });

    if (POSTGRES_SUPERUSER_URL) {
      const superPool = createPgPool(POSTGRES_SUPERUSER_URL, { max: 1 });
      try {
        await expect(assertNonPrivilegedRole(superPool)).rejects.toThrow(PrivilegedRoleError);
      } finally {
        await superPool.end();
      }

      const badConfig = parseSyncHubConfig({
        APP_DATABASE_URL: POSTGRES_SUPERUSER_URL,
        LOG_LEVEL: 'silent',
        SYNC_HUB_SESSION_SECRET: TEST_SESSION_SECRET,
        SYNC_HUB_LEASE_PRIVATE_KEY: TEST_LEASE_PRIVATE_KEY_BASE64,
      });
      await expect(startSyncHubServer(badConfig)).rejects.toThrow(PrivilegedRoleError);
    }
  });

  it('enforces ENABLE + FORCE ROW LEVEL SECURITY on all 6 tenant tables', async () => {
    const result = await migratorPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY($1::text[])
      ORDER BY c.relname ASC
      `,
      [
        [
          'tenants',
          'memberships',
          'projects',
          'memory_events',
          'memory_items',
          'team_notifications',
        ],
      ],
    );

    expect(result.rows).toEqual([
      { relname: 'memberships', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'memory_events', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'memory_items', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'projects', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'team_notifications', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'tenants', relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it('enforces least-privilege grants for memorybox_app (no schema_migrations access, append-only memory_events)', async () => {
    await expect(appPool.query('SELECT * FROM schema_migrations')).rejects.toMatchObject({
      code: '42501',
    });

    await expect(
      appPool.query("UPDATE memory_events SET operation_type = 'TAMPERED' WHERE false"),
    ).rejects.toMatchObject({
      code: '42501',
    });

    await expect(appPool.query('DELETE FROM memory_events WHERE false')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('scopes app.tenant_id and app.principal_id strictly to transactions with zero pool leakage', async () => {
    const inside = await withTenantTx(
      singleConnAppPool,
      { tenantId: 'ten_pg_test_a', principalId: 'usr_pg_test_1' },
      async (client) => {
        const res = await client.query<{ tenant_id: string | null; principal_id: string | null }>(
          `SELECT
             nullif(current_setting('app.tenant_id', true), '') AS tenant_id,
             nullif(current_setting('app.principal_id', true), '') AS principal_id`,
        );
        return res.rows[0];
      },
    );

    expect(inside).toEqual({
      tenant_id: 'ten_pg_test_a',
      principal_id: 'usr_pg_test_1',
    });

    // Immediately reuse the single pooled connection outside any tenant tx
    const afterCommit = await singleConnAppPool.query<{
      tenant_id: string | null;
      principal_id: string | null;
    }>(
      `SELECT
         nullif(current_setting('app.tenant_id', true), '') AS tenant_id,
         nullif(current_setting('app.principal_id', true), '') AS principal_id`,
    );
    expect(afterCommit.rows[0]).toEqual({
      tenant_id: null,
      principal_id: null,
    });

    // Also verify rollback resets SET LOCAL cleanly
    await expect(
      withTenantTx(
        singleConnAppPool,
        { tenantId: 'ten_pg_test_b', principalId: 'usr_pg_test_2' },
        async () => {
          throw new Error('force rollback');
        },
      ),
    ).rejects.toThrow('force rollback');

    const afterRollback = await singleConnAppPool.query<{ tenant_id: string | null }>(
      `SELECT nullif(current_setting('app.tenant_id', true), '') AS tenant_id`,
    );
    expect(afterRollback.rows[0]).toEqual({ tenant_id: null });
  });

  it('serves GET /healthz and GET /readyz 200 backed by PostgreSQL 16 via memorybox_app', async () => {
    const server = createSyncHubServer({
      pool: appPool,
      roleName: 'memorybox_app',
      sessionSecret: TEST_SESSION_SECRET,
      leasePrivateKey: TEST_LEASE_PRIVATE_KEY_PEM,
      logLevel: 'silent',
    });

    try {
      const health = await server.inject({ method: 'GET', url: '/healthz' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({ status: 'ok', service: 'memorybox-sync-hub' });

      const ready = await server.inject({ method: 'GET', url: '/readyz' });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({
        status: 'ready',
        database: 'ok',
        role: 'memorybox_app',
      });
    } finally {
      await server.close();
    }
  });
});
