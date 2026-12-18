import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgPool, withTenantTx, type PgPoolLike } from '../../src/index.js';
import {
  ForcedRollback,
  RLS_ENV,
  RUN_ID,
  dropTenants,
  openRlsHarness,
  seedTenant,
  type RlsHarness,
  type TenantFixture,
} from './support.js';

const POOL_MAX = 2;
const ROUNDS = 3;
const TASKS_PER_ROUND = 40;

type Mode = 'commit' | 'rollback' | 'sql-error';

interface TaskOutcome {
  readonly index: number;
  readonly tenantId: string;
  readonly mode: Mode;
  readonly projectId: string;
  readonly pids: number[];
  readonly violations: string[];
}

let h: RlsHarness;
let stressPool: PgPoolLike;
let tenantA: TenantFixture;
let tenantB: TenantFixture;

beforeAll(async () => {
  h = await openRlsHarness();
  stressPool = createPgPool(RLS_ENV.appDatabaseUrl, {
    max: POOL_MAX,
    applicationName: 'memorybox-rls-stress',
  });
  tenantA = await seedTenant(h.fixturePool, 'ca');
  tenantB = await seedTenant(h.fixturePool, 'cb');
});

afterAll(async () => {
  await stressPool?.end().catch(() => undefined);
  if (h !== undefined) {
    await dropTenants(
      h.fixturePool,
      [tenantA?.tenantId, tenantB?.tenantId].filter((id): id is string => id !== undefined),
    );
    await h.close();
  }
});

function modeFor(index: number): Mode {
  if (index % 4 === 3) return 'rollback';
  if (index % 4 === 1) return 'sql-error';
  return 'commit';
}

async function runTask(round: number, index: number): Promise<TaskOutcome> {
  const fixture = index % 2 === 0 ? tenantA : tenantB;
  const other = fixture === tenantA ? tenantB : tenantA;
  const mode = modeFor(index);
  const projectId = `prj_stress_${RUN_ID}_${round}_${index}`;
  const pids: number[] = [];
  const violations: string[] = [];

  const check = async (
    client: Parameters<Parameters<typeof withTenantTx>[2]>[0],
    stage: string,
  ): Promise<void> => {
    const ctx = await client.query<{
      pid: number;
      tenant: string | null;
      principal: string | null;
    }>(
      `SELECT pg_backend_pid() AS pid,
              nullif(current_setting('app.tenant_id', true), '') AS tenant,
              nullif(current_setting('app.principal_id', true), '') AS principal`,
    );
    const row = ctx.rows[0];
    if (row === undefined) {
      violations.push(`${stage}: no context row`);
      return;
    }
    pids.push(row.pid);
    if (row.tenant !== fixture.tenantId) {
      violations.push(`${stage}: app.tenant_id=${row.tenant} expected ${fixture.tenantId}`);
    }
    if (row.principal !== fixture.principals.member) {
      violations.push(`${stage}: app.principal_id=${row.principal}`);
    }

    const items = await client.query<{ tenant_id: string }>(
      'SELECT DISTINCT tenant_id FROM memory_items',
    );
    const foreignProjects = await client.query('SELECT 1 FROM projects WHERE tenant_id <> $1', [
      fixture.tenantId,
    ]);
    const foreignEvents = await client.query(
      'SELECT 1 FROM memory_events WHERE operation_id = ANY($1::text[])',
      [other.operationIds],
    );
    if (items.rows.some((r) => r.tenant_id !== fixture.tenantId) || items.rows.length !== 1) {
      violations.push(`${stage}: memory_items tenants ${JSON.stringify(items.rows)}`);
    }
    if (foreignProjects.rowCount !== 0) {
      violations.push(`${stage}: saw ${foreignProjects.rowCount} foreign projects`);
    }
    if (foreignEvents.rowCount !== 0) {
      violations.push(`${stage}: saw ${foreignEvents.rowCount} foreign events`);
    }
  };

  try {
    await withTenantTx(
      stressPool,
      { tenantId: fixture.tenantId, principalId: fixture.principals.member },
      async (client) => {
        await check(client, 'start');
        // Jitter so transactions on the two pooled connections interleave.
        await client.query('SELECT pg_sleep($1)', [((index * 7) % 5) / 1000]);
        await client.query(
          'INSERT INTO projects (id, tenant_id, slug, name) VALUES ($1, $2, $1, $1)',
          [projectId, fixture.tenantId],
        );
        await check(client, 'after-insert');

        if (mode === 'rollback') {
          throw new ForcedRollback();
        }
        if (mode === 'sql-error') {
          // Cross-tenant write fails mid-transaction (42501) → ROLLBACK path.
          await client.query(
            'INSERT INTO projects (id, tenant_id, slug, name) VALUES ($1, $2, $1, $1)',
            [`${projectId}_evil`, other.tenantId],
          );
          violations.push('cross-tenant insert unexpectedly succeeded');
        }
      },
    );
    if (mode !== 'commit') {
      violations.push(`mode ${mode} unexpectedly committed`);
    }
  } catch (error) {
    if (mode === 'commit') {
      violations.push(`commit task failed: ${String(error)}`);
    } else if (mode === 'rollback' && !(error instanceof ForcedRollback)) {
      violations.push(`rollback task failed unexpectedly: ${String(error)}`);
    } else if (mode === 'sql-error' && (error as { code?: string }).code !== '42501') {
      violations.push(`sql-error task got ${String(error)}`);
    }
  }

  return { index, tenantId: fixture.tenantId, mode, projectId, pids, violations };
}

describe('RLS under concurrency on a tiny pool (SET LOCAL never leaks)', () => {
  it(`runs ${ROUNDS}×${TASKS_PER_ROUND} interleaved tenant transactions on max=${POOL_MAX} with zero leakage`, async () => {
    const outcomes: TaskOutcome[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const batch = await Promise.all(
        Array.from({ length: TASKS_PER_ROUND }, (_, index) => runTask(round, index)),
      );
      outcomes.push(...batch);

      // Between rounds, the reused connections must carry no tenant context.
      const idle = await Promise.all(
        Array.from({ length: POOL_MAX * 3 }, () =>
          stressPool.query<{ tenant: string | null; principal: string | null }>(
            `SELECT nullif(current_setting('app.tenant_id', true), '') AS tenant,
                    nullif(current_setting('app.principal_id', true), '') AS principal`,
          ),
        ),
      );
      for (const result of idle) {
        expect(result.rows[0]).toEqual({ tenant: null, principal: null });
      }
      const leaked = await Promise.all(
        Array.from({ length: POOL_MAX * 2 }, () => stressPool.query('SELECT 1 FROM memory_items')),
      );
      expect(leaked.map((r) => r.rowCount)).toEqual(leaked.map(() => 0));
    }

    expect(outcomes.flatMap((o) => o.violations.map((v) => `#${o.index}: ${v}`))).toEqual([]);

    // The pool really was tiny and connections really were reused across tenants.
    const pids = new Set(outcomes.flatMap((o) => o.pids));
    expect(pids.size).toBeGreaterThanOrEqual(1);
    expect(pids.size).toBeLessThanOrEqual(POOL_MAX);
    for (const pid of pids) {
      const tenantsOnPid = new Set(
        outcomes.filter((o) => o.pids.includes(pid)).map((o) => o.tenantId),
      );
      expect(tenantsOnPid.size).toBe(2);
    }

    // Out-of-band verification: committed rows landed in the right tenant; rolled back rows vanished.
    const stored = await h.fixturePool.query<{ id: string; tenant_id: string }>(
      'SELECT id, tenant_id FROM projects WHERE id LIKE $1',
      [`prj\\_stress\\_${RUN_ID}\\_%`],
    );
    const storedById = new Map(stored.rows.map((r) => [r.id, r.tenant_id]));
    const committed = outcomes.filter((o) => o.mode === 'commit');
    expect(storedById.size).toBe(committed.length);
    for (const outcome of committed) {
      expect(storedById.get(outcome.projectId)).toBe(outcome.tenantId);
    }
    expect([...storedById.keys()].some((id) => id.endsWith('_evil'))).toBe(false);
  });
});
