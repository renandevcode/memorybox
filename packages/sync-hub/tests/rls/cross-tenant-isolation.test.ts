import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenantContextError, withTenantTx } from '../../src/index.js';
import {
  ForcedRollback,
  RUN_ID,
  TENANT_TABLES,
  asTenant,
  dropTenants,
  insertItem,
  openRlsHarness,
  seedTenant,
  snapshotTenant,
  type RlsHarness,
  type TenantFixture,
} from './support.js';

let h: RlsHarness;
let tenantA: TenantFixture;
let tenantB: TenantFixture;

beforeAll(async () => {
  h = await openRlsHarness();
  tenantA = await seedTenant(h.fixturePool, 'xa');
  tenantB = await seedTenant(h.fixturePool, 'xb');
});

afterAll(async () => {
  if (h !== undefined) {
    await dropTenants(
      h.fixturePool,
      [tenantA?.tenantId, tenantB?.tenantId].filter((id): id is string => id !== undefined),
    );
    await h.close();
  }
});

/** Runs as tenant A; unknown statements' errors propagate (tx rolled back). */
const asA = <T>(fn: Parameters<typeof asTenant<T>>[2]) => asTenant(h.appPool, tenantA, fn);

describe('RLS cross-tenant isolation (memorybox_app, two real tenants)', () => {
  it('fixtures are non-vacuous: tenant B really owns rows in all 6 tables', async () => {
    const snapshot = await snapshotTenant(h.fixturePool, tenantB.tenantId);
    for (const { table } of TENANT_TABLES) {
      expect(snapshot[table]?.length, table).toBeGreaterThan(0);
    }
  });

  describe('cross reads', () => {
    for (const { table, tenantColumn } of TENANT_TABLES) {
      it(`${table}: tenant A sees only its own rows and zero rows of tenant B`, async () => {
        const { own, other } = await asA(async (client) => {
          const all = await client.query<{ tid: string }>(
            `SELECT ${tenantColumn} AS tid FROM ${table}`,
          );
          const targeted = await client.query(`SELECT 1 FROM ${table} WHERE ${tenantColumn} = $1`, [
            tenantB.tenantId,
          ]);
          return { own: all.rows, other: targeted.rowCount };
        });
        expect(own.length).toBeGreaterThan(0);
        expect(new Set(own.map((r) => r.tid))).toEqual(new Set([tenantA.tenantId]));
        expect(other).toBe(0);
      });
    }

    it('point lookups and full-text search never return tenant B rows', async () => {
      const result = await asA(async (client) => {
        const byId = await client.query('SELECT id FROM memory_items WHERE id = ANY($1::text[])', [
          [tenantB.itemId, tenantB.orgItemId],
        ]);
        const fts = await client.query(
          `SELECT id FROM memory_items WHERE search_tsv @@ plainto_tsquery('portuguese', $1)`,
          [tenantB.secretWord],
        );
        const ownFts = await client.query(
          `SELECT id FROM memory_items WHERE search_tsv @@ plainto_tsquery('portuguese', $1)`,
          [tenantA.secretWord],
        );
        const events = await client.query(
          'SELECT server_seq FROM memory_events WHERE operation_id = ANY($1::text[])',
          [tenantB.operationIds],
        );
        const notif = await client.query('SELECT id FROM team_notifications WHERE id = $1', [
          tenantB.notificationId,
        ]);
        const membership = await client.query(
          'SELECT role FROM memberships WHERE principal_id = $1',
          [tenantB.principals.owner],
        );
        return {
          byId: byId.rowCount,
          fts: fts.rowCount,
          ownFts: ownFts.rowCount,
          events: events.rowCount,
          notif: notif.rowCount,
          membership: membership.rowCount,
        };
      });
      expect(result).toEqual({ byId: 0, fts: 0, ownFts: 2, events: 0, notif: 0, membership: 0 });
    });
  });

  describe('cross writes', () => {
    let before: Record<string, unknown[]>;

    beforeAll(async () => {
      before = await snapshotTenant(h.fixturePool, tenantB.tenantId);
    });

    it('INSERT with tenant B tenant_id is blocked by WITH CHECK (or missing grant) in every table', async () => {
      const B = tenantB.tenantId;
      const attempts: Array<[string, string, unknown[]]> = [
        [
          'tenants',
          'INSERT INTO tenants (id, slug, name) VALUES ($1, $1, $1)',
          [`ten_evil_${RUN_ID}`],
        ],
        [
          'memberships (privilege escalation)',
          `INSERT INTO memberships (tenant_id, principal_id, role) VALUES ($1, $2, 'owner')`,
          [B, tenantA.principals.owner],
        ],
        [
          'projects',
          'INSERT INTO projects (id, tenant_id, slug, name) VALUES ($1, $2, $1, $1)',
          [`prj_evil_${RUN_ID}`, B],
        ],
        [
          'memory_items',
          `INSERT INTO memory_items (id, tenant_id, scope, epistemic_type, lifecycle, origin,
             title, summary, body_md, provenance_json, content_hash)
           VALUES ($1, $2, 'org', 'decision', 'active', 'agent', 'x', 'x', 'x', '{}', 'h')`,
          [`itm_evil_${RUN_ID}`, B],
        ],
        [
          'memory_events',
          `INSERT INTO memory_events (operation_id, tenant_id, entity_id, actor_id, device_id,
             operation_type, expected_version, resulting_version, payload_json, provenance_json)
           VALUES ($1, $2, 'e', $3, 'd', 'PROPOSE_ITEM', 0, 1, '{}', '{}')`,
          [`op_evil_${RUN_ID}`, B, tenantA.principals.owner],
        ],
        [
          'team_notifications',
          `INSERT INTO team_notifications (id, tenant_id, from_principal_id, to_principal_id,
             summary, expires_at)
           VALUES ($1, $2, $3, $4, 'x', now() + interval '1 day')`,
          [`ntf_evil_${RUN_ID}`, B, tenantA.principals.owner, tenantB.principals.owner],
        ],
      ];

      for (const [label, sql, params] of attempts) {
        await expect(
          asA((client) => client.query(sql, params)),
          label,
        ).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('UPDATE and DELETE targeting tenant B rows affect 0 rows', async () => {
      const B = tenantB;
      const statements: Array<[string, unknown[]]> = [
        [
          'UPDATE tenants SET acl_version = acl_version + 1, name = $2 WHERE id = $1',
          [B.tenantId, 'pwned'],
        ],
        [
          `UPDATE memberships SET role = 'owner', revoked_at = NULL WHERE tenant_id = $1`,
          [B.tenantId],
        ],
        [
          'UPDATE memberships SET revoked_at = NULL WHERE principal_id = $1',
          [B.principals.revoked],
        ],
        ['UPDATE projects SET name = $2 WHERE id = $1', [B.projectId, 'pwned']],
        [
          `UPDATE memory_items SET lifecycle = 'active', title = $2 WHERE id = $1`,
          [B.orgItemId, 'pwned'],
        ],
        ['UPDATE memory_items SET title = $2 WHERE tenant_id = $1', [B.tenantId, 'pwned']],
        ['UPDATE team_notifications SET acked_at = now() WHERE id = $1', [B.notificationId]],
        ['DELETE FROM memberships WHERE tenant_id = $1', [B.tenantId]],
        ['DELETE FROM team_notifications WHERE id = $1', [B.notificationId]],
        ['DELETE FROM memory_items WHERE id = ANY($1::text[])', [[B.itemId, B.orgItemId]]],
        ['DELETE FROM projects WHERE id = $1', [B.projectId]],
      ];

      const counts = await asA(async (client) => {
        const out: Array<number | null> = [];
        for (const [sql, params] of statements) {
          out.push((await client.query(sql, params)).rowCount);
        }
        return out;
      });
      expect(counts).toEqual(statements.map(() => 0));
    });

    it('moving an own row into tenant B is blocked by WITH CHECK', async () => {
      await expect(
        asA((client) =>
          client.query('UPDATE memory_items SET tenant_id = $1 WHERE id = $2', [
            tenantB.tenantId,
            tenantA.orgItemId,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        asA((client) =>
          client.query('UPDATE memberships SET tenant_id = $1 WHERE principal_id = $2', [
            tenantB.tenantId,
            tenantA.principals.owner,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('memory_events is append-only: UPDATE/DELETE denied by privilege (42501), even on own rows', async () => {
      await expect(
        asA((client) =>
          client.query(
            `UPDATE memory_events SET operation_type = 'TAMPERED' WHERE tenant_id = $1`,
            [tenantB.tenantId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        asA((client) =>
          client.query('DELETE FROM memory_events WHERE tenant_id = $1', [tenantA.tenantId]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    it('tenant B data is byte-for-byte unchanged after every cross-write attempt', async () => {
      expect(await snapshotTenant(h.fixturePool, tenantB.tenantId)).toEqual(before);
    });
  });

  describe('composite foreign keys block cross-tenant references', () => {
    const A = () => tenantA.tenantId;

    it('memory_items / memory_events / team_notifications cannot point at tenant B project_id', async () => {
      const attempts: Array<[string, (projectId: string) => [string, unknown[]]]> = [
        [
          'memory_items',
          (projectId) => [
            `INSERT INTO memory_items (id, tenant_id, project_id, scope, epistemic_type, lifecycle,
               origin, title, summary, body_md, provenance_json, content_hash)
             VALUES ($1, $2, $3, 'project', 'decision', 'proposed', 'agent', 'x', 'x', 'x', '{}', 'h')`,
            [`itm_fk_${projectId}`, A(), projectId],
          ],
        ],
        [
          'memory_events',
          (projectId) => [
            `INSERT INTO memory_events (operation_id, tenant_id, project_id, entity_id, actor_id,
               device_id, operation_type, expected_version, resulting_version, payload_json,
               provenance_json)
             VALUES ($1, $2, $3, 'e', $4, 'd', 'PROPOSE_ITEM', 0, 1, '{}', '{}')`,
            [`op_fk_${projectId}`, A(), projectId, tenantA.principals.member],
          ],
        ],
        [
          'team_notifications',
          (projectId) => [
            `INSERT INTO team_notifications (id, tenant_id, project_id, from_principal_id,
               to_principal_id, summary, expires_at)
             VALUES ($1, $2, $3, $4, $5, 'x', now() + interval '1 day')`,
            [
              `ntf_fk_${projectId}`,
              A(),
              projectId,
              tenantA.principals.member,
              tenantA.principals.owner,
            ],
          ],
        ],
      ];

      for (const [label, build] of attempts) {
        // Positive control: the same statement with tenant A's own project succeeds.
        await expect(
          asA(async (client) => {
            const [sql, params] = build(tenantA.projectId);
            await client.query(sql, params);
            throw new ForcedRollback();
          }),
          `${label} (own project)`,
        ).rejects.toBeInstanceOf(ForcedRollback);

        const [sql, params] = build(tenantB.projectId);
        await expect(
          asA((client) => client.query(sql, params)),
          label,
        ).rejects.toMatchObject({
          code: '23503',
        });
      }
    });

    it('team_notifications cannot reference a tenant B memory item (ref_memory_id)', async () => {
      const insert = (refId: string) =>
        asA(async (client) => {
          await client.query(
            `INSERT INTO team_notifications (id, tenant_id, from_principal_id, to_principal_id,
               summary, ref_memory_id, expires_at)
             VALUES ($1, $2, $3, $4, 'x', $5, now() + interval '1 day')`,
            [
              `ntf_ref_${refId}`,
              tenantA.tenantId,
              tenantA.principals.member,
              tenantA.principals.owner,
              refId,
            ],
          );
          throw new ForcedRollback();
        });

      await expect(insert(tenantA.orgItemId)).rejects.toBeInstanceOf(ForcedRollback);
      await expect(insert(tenantB.orgItemId)).rejects.toMatchObject({ code: '23503' });
    });
  });

  describe('fail-closed without app.tenant_id', () => {
    it('memorybox_app outside withTenantTx sees 0 rows in all 6 tables (principals stay global)', async () => {
      for (const { table } of TENANT_TABLES) {
        const result = await h.appPool.query(`SELECT 1 FROM ${table}`);
        expect(result.rowCount, table).toBe(0);
      }
      const principals = await h.appPool.query('SELECT 1 FROM principals WHERE id = $1', [
        tenantA.principals.owner,
      ]);
      expect(principals.rowCount).toBe(1);
    });

    it('memorybox_app outside withTenantTx cannot INSERT and UPDATE/DELETE touch 0 rows', async () => {
      await expect(
        h.appPool.query(
          'INSERT INTO projects (id, tenant_id, slug, name) VALUES ($1, $2, $1, $1)',
          [`prj_noctx_${RUN_ID}`, tenantA.tenantId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await expect(
        h.appPool.query(
          `INSERT INTO memory_items (id, tenant_id, scope, epistemic_type, lifecycle, origin,
             title, summary, body_md, provenance_json, content_hash)
           VALUES ($1, $2, 'org', 'decision', 'active', 'agent', 'x', 'x', 'x', '{}', 'h')`,
          [`itm_noctx_${RUN_ID}`, tenantA.tenantId],
        ),
      ).rejects.toMatchObject({ code: '42501' });

      expect((await h.appPool.query(`UPDATE memory_items SET title = 'pwned'`)).rowCount).toBe(0);
      expect((await h.appPool.query('DELETE FROM team_notifications')).rowCount).toBe(0);
      expect((await h.appPool.query('DELETE FROM memberships')).rowCount).toBe(0);
    });

    it('an explicitly empty or unknown app.tenant_id also yields 0 rows', async () => {
      for (const value of ['', `ten_ghost_${RUN_ID}`]) {
        const client = await h.appPool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [value]);
          for (const { table } of TENANT_TABLES) {
            expect(
              (await client.query(`SELECT 1 FROM ${table}`)).rowCount,
              `${table} '${value}'`,
            ).toBe(0);
          }
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      }
    });

    it('withTenantTx refuses empty tenant/principal identifiers before opening a transaction', async () => {
      await expect(
        withTenantTx(h.appPool, { tenantId: '  ', principalId: 'x' }, async () => 1),
      ).rejects.toBeInstanceOf(TenantContextError);
      await expect(
        withTenantTx(h.appPool, { tenantId: tenantA.tenantId, principalId: '' }, async () => 1),
      ).rejects.toBeInstanceOf(TenantContextError);
    });
  });

  it('an own-tenant insert under withTenantTx is visible to A and invisible to B', async () => {
    const itemId = `itm_vis_${RUN_ID}`;
    await asA((client) =>
      insertItem(client, {
        id: itemId,
        tenantId: tenantA.tenantId,
        projectId: tenantA.projectId,
        scope: 'project',
        lifecycle: 'proposed',
        title: 'visibilidade',
        origin: 'agent',
      }),
    );
    const seenByA = await asA((c) => c.query('SELECT 1 FROM memory_items WHERE id = $1', [itemId]));
    const seenByB = await asTenant(h.appPool, tenantB, (c) =>
      c.query('SELECT 1 FROM memory_items WHERE id = $1', [itemId]),
    );
    expect(seenByA.rowCount).toBe(1);
    expect(seenByB.rowCount).toBe(0);
  });
});
